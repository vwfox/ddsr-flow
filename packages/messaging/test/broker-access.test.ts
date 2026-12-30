// The login at the DDSR broker and at its MQTT broker (broker-access.ts): the token reaches the
// broker and nothing else, the certificate only the configured MQTT broker.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FlowClient, accessFromEnv, brokerAccess, resetBrokerAccess } from '../src/index.js';
import { below } from '../src/broker-access.js';

const BROKER = 'http://broker.test:8887/ddsr/rest';
const TOKEN = 'http://portal.test/token';
const LOGIN = { DDSR_BROKER_URL: BROKER, DDSR_TOKEN_URI: TOKEN, DDSR_CLIENT_ID: 'app-flow', DDSR_CLIENT_SECRET: 's3cret' };

const piCatalog = readFileSync(new URL('../../catalog/test/fixtures/pi-catalog.xmi', import.meta.url), 'utf8');

function fakeNet() {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (url === TOKEN) return new Response(JSON.stringify({ access_token: 'T1', expires_in: 300 }));
    return new Response(piCatalog);
  }) as typeof fetch;
  return { calls, fetcher, auth: (url: string) => calls.filter((c) => c.url === url).map((c) => c.auth) };
}

describe('the token', () => {
  it('goes to URLs below the broker, one token for many calls', async () => {
    const net = fakeNet();
    const { fetcher } = accessFromEnv(LOGIN, net.fetcher);
    await Promise.all([fetcher!(`${BROKER}/catalog/`), fetcher!(`${BROKER}/events`)]);
    await fetcher!(new URL(`${BROKER}/models?nsURI=x`));
    expect(net.auth(`${BROKER}/catalog/`)).toEqual(['Bearer T1']);
    expect(net.auth(`${BROKER}/models?nsURI=x`)).toEqual(['Bearer T1']);
    expect(net.auth(TOKEN)).toEqual([`Basic ${btoa('app-flow:s3cret')}`]);
  });

  it.each([
    'http://evil.test/ddsr/rest/catalog/',
    'http://broker.test:8888/ddsr/rest/catalog/',
    'https://broker.test:8887/ddsr/rest/catalog/',
    'http://broker.test:8887/ddsr/restricted',
    'http://broker.test:8887/ddsr/rest/../../other',
    'http://broker.test:8887@evil.test/ddsr/rest/catalog/',
  ])('does not go to %s', async (url) => {
    const net = fakeNet();
    await accessFromEnv(LOGIN, net.fetcher).fetcher!(url);
    expect(net.calls).toEqual([{ url, auth: null }]);
  });

  it('leaves the Authorization of a caller as it is', async () => {
    const net = fakeNet();
    await accessFromEnv(LOGIN, net.fetcher).fetcher!(`${BROKER}/tags/tree`, { headers: { authorization: 'Bearer user' } });
    expect(net.calls).toEqual([{ url: `${BROKER}/tags/tree`, auth: 'Bearer user' }]);
  });

  it('knows what lies below a base', () => {
    expect(below(`${BROKER}/`, BROKER)).toBe(true);
    expect(below(BROKER, 'not a url')).toBe(false);
  });
});

describe('the environment', () => {
  it('without a login changes nothing', () => {
    const a = accessFromEnv({});
    expect([a.defaults, a.fetcher, a.consumer, a.tlsFor('mqtts://x:8883')]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('names the broker for new flows without a login', () => {
    const a = accessFromEnv({ DDSR_BROKER_URL: BROKER, DDSR_MQTT_URL: 'mqtt://m:1883' });
    expect(a.defaults).toEqual({ url: BROKER, mqttUrl: 'mqtt://m:1883' });
    expect(a.fetcher).toBeUndefined();
  });

  it('says what is missing, and never the secret', () => {
    expect(() => accessFromEnv({ DDSR_BROKER_URL: BROKER, DDSR_CLIENT_ID: 'a', DDSR_CLIENT_SECRET: 's3cret' })).toThrow(/^login at the DDSR broker: DDSR_TOKEN_URI missing$/);
    expect(() => accessFromEnv({ ...LOGIN, DDSR_BROKER_URL: '' })).toThrow(/DDSR_BROKER_URL missing/);
    expect(() => accessFromEnv({ ...LOGIN, DDSR_CLIENT_SECRET_FILE: '/no/such/file' })).toThrow(/DDSR_CLIENT_SECRET_FILE/);
    expect(() => accessFromEnv({ DDSR_MQTT_URL: 'mqtts://m:8883', DDSR_MQTT_CERT: 'c' })).toThrow(/DDSR_MQTT_KEY, DDSR_MQTT_CA missing/);
  });
});

describe('a FlowClient of this process', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(LOGIN)) delete process.env[k];
    resetBrokerAccess();
  });

  it('reads the catalog with the login; REST calls of services go without it', async () => {
    const net = fakeNet();
    globalThis.fetch = net.fetcher;
    Object.assign(process.env, LOGIN);
    resetBrokerAccess();
    const client = new FlowClient({ url: BROKER });
    await client.rest.catalog();
    await client.messaging.registry();
    // one shared catalog: one GET
    expect(net.auth(`${BROKER}/catalog/`)).toEqual(['Bearer T1']);
    const [impl] = await client.rest.implementations('matter.OnOff', 'matter:2/1');
    expect(impl).toBeDefined();
    await client.rest.state('matter.OnOff', 'matter:2/1').catch(() => undefined);
    const others = net.calls.filter((c) => c.url !== TOKEN && c.url !== `${BROKER}/catalog/`);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((c) => c.auth === null)).toBe(true);
    await client.close();
  });
});

const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

describe.skipIf(!openssl)('the certificate', () => {
  let dir = '';
  let port = 0;
  const seen: Array<string | undefined> = [];
  const sockets = new Set<TLSSocket>();
  let server: ReturnType<typeof createServer>;
  const file = (n: string) => join(dir, n);
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'flow-mqtt-tls-'));
    writeFileSync(file('san.txt'), 'subjectAltName=DNS:localhost');
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=test-ca', '-days', '2');
    for (const [name, cn] of [['server', 'localhost'], ['client', 'flow.own.1']]) {
      run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${cn}`);
      run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.pem`, '-days', '2', '-extfile', 'san.txt');
    }
    // no MQTT broker: it takes a certificate of the CA only, and answers CONNECT with CONNACK
    server = createServer({ cert: readFileSync(file('server.pem')), key: readFileSync(file('server.key')), ca: readFileSync(file('ca.pem')), requestCert: true, rejectUnauthorized: true }, (socket) => {
      sockets.add(socket);
      seen.push(socket.getPeerCertificate().subject?.CN as string | undefined);
      socket.on('error', () => undefined);
      socket.once('data', () => socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00])));
    });
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((r) => server.listen(0, 'localhost', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
    rmSync(dir, { recursive: true, force: true });
  });
  const env = (url: string) => ({ DDSR_MQTT_URL: url, DDSR_MQTT_CERT_FILE: file('client.pem'), DDSR_MQTT_KEY_FILE: file('client.key'), DDSR_MQTT_CA_FILE: file('ca.pem') });

  it.each(['ssl', 'mqtts', 'tls'])('is shown to the configured broker (%s://), with its name as consumer', async (scheme) => {
    const a = accessFromEnv(env(`${scheme}://localhost:${port}`));
    expect(a.consumer).toBe('flow.own.1');
    const before = seen.length;
    const client = await a.clientFactory(`ssl://localhost:${port}`, 'test');
    expect(seen.slice(before)).toEqual(['flow.own.1']);
    (client as unknown as { end(force: boolean): void }).end(true);
  });

  it('is not for another host or port, and not for a plain connection', () => {
    const a = accessFromEnv(env(`ssl://localhost:${port}`));
    expect(a.tlsFor(`mqtts://localhost:${port}`)).toBeDefined();
    for (const url of [`mqtts://evil.test:${port}`, 'mqtts://localhost:1', `mqtt://localhost:${port}`, 'x']) expect(a.tlsFor(url)).toBeUndefined();
    expect(() => accessFromEnv(env('mqtt://localhost:1883'))).toThrow(/mqtts:/);
  });
});

it('reads the environment of the process once', () => {
  resetBrokerAccess();
  expect(brokerAccess()).toBe(brokerAccess());
});

describe('calls of services (DDSR_SERVICES)', () => {
  const ANNOUNCED = 'http://localhost:9090/api/notes';
  const INSIDE = 'http://gateway.test:9090/notes';
  const env = { ...LOGIN, DDSR_SERVICES: `${ANNOUNCED}=${INSIDE}\n http://plain.test/svc/` };

  it('go to the address this process reaches, with the token', async () => {
    const net = fakeNet();
    const { serviceFetcher } = accessFromEnv(env, net.fetcher);
    await serviceFetcher!(`${ANNOUNCED}/notify?title=a%20b`, { method: 'POST' });
    await serviceFetcher!('http://plain.test/svc/state');
    expect(net.auth(`${INSIDE}/notify?title=a%20b`)).toEqual(['Bearer T1']);
    expect(net.auth('http://plain.test/svc/state')).toEqual(['Bearer T1']);
  });

  it.each([
    `${ANNOUNCED}-other/notify`,
    `${ANNOUNCED}/../admin`,
    `${ANNOUNCED}/%2e%2e/admin`,
    'http://evil.test/api/notes/notify',
    `${BROKER}/catalog/`,
  ])('leave %s as it is, without the token', async (url) => {
    const net = fakeNet();
    await accessFromEnv(env, net.fetcher).serviceFetcher!(url);
    expect(net.calls).toEqual([{ url, auth: null }]);
  });

  it('do not follow a redirect', async () => {
    let redirect: string | undefined;
    const inner = (async (url: string, init?: RequestInit) => {
      if (url === TOKEN) return new Response(JSON.stringify({ access_token: 'T1', expires_in: 300 }));
      redirect = init?.redirect;
      return new Response('');
    }) as typeof fetch;
    await accessFromEnv(env, inner).serviceFetcher!(`${ANNOUNCED}/notify`);
    expect(redirect).toBe('error');
  });

  it('need a login and valid addresses', () => {
    expect(accessFromEnv(LOGIN).serviceFetcher).toBeUndefined();
    expect(() => accessFromEnv({ DDSR_SERVICES: ANNOUNCED })).toThrow(/needs the login/);
    for (const bad of ['notes', 'ftp://a/b', 'http://a=b=c', 'http://u:p@a/b', 'http://a/b?x']) {
      expect(() => accessFromEnv({ ...LOGIN, DDSR_SERVICES: bad })).toThrow(/DDSR_SERVICES/);
    }
  });
});
