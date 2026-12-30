// The server at a DDSR broker that asks for a login: the editor's routes read with the server's own
// token, a change of the tags never does, and the editor is told the broker but not the login.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { resetBrokerAccess } from '@ddsr-flow/messaging';
import { FlowServer } from '../src/index.js';

const BROKER = 'http://broker.test:8887/ddsr/rest';
const ENV = { DDSR_BROKER_URL: BROKER, DDSR_TOKEN_URI: 'http://portal.test/token', DDSR_CLIENT_ID: 'app-flow', DDSR_CLIENT_SECRET: 's3cret', DDSR_MQTT_URL: 'mqtt://mqtt.test:1883' };
const catalog = readFileSync(new URL('../../catalog/test/fixtures/pi-catalog.xmi', import.meta.url), 'utf8');
const realFetch = globalThis.fetch;
const asked: Array<{ method: string; url: string; auth: string | null }> = [];
let dir = '';
let server: FlowServer;
let url = '';

beforeAll(async () => {
  Object.assign(process.env, ENV);
  resetBrokerAccess();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    if (u.startsWith('http://127.0.0.1')) return realFetch(input, init);
    if (u === ENV.DDSR_TOKEN_URI) return new Response(JSON.stringify({ access_token: 'T1', expires_in: 300 }));
    const auth = new Headers(init?.headers).get('authorization');
    asked.push({ method: init?.method ?? 'GET', url: u, auth });
    if (auth !== 'Bearer T1') return new Response('', { status: 401 });
    if (u.includes('/tags/tree')) return new Response('<tags:TagRegistry xmlns:tags="http://eclipse.org/fennec/tags/1.0"/>');
    return new Response(catalog);
  }) as typeof fetch;
  dir = mkdtempSync(join(tmpdir(), 'flow-login-'));
  server = new FlowServer({ dataDir: dir, port: 0, logLevel: 'off', catalogCheck: false, editorDir: false });
  url = `http://127.0.0.1:${(await server.start()).port}`;
});
afterAll(async () => {
  await server?.stop();
  globalThis.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetBrokerAccess();
  rmSync(dir, { recursive: true, force: true });
});
const at = (path: string, broker = BROKER) => `${url}/api/${path}?url=${encodeURIComponent(broker)}`;

it('reads catalog, models and tags with its login', async () => {
  for (const path of ['contracts', 'catalog/xmi', 'tags/tree']) expect((await fetch(at(path))).status, path).toBe(200);
  expect((await fetch(`${at('models/content')}&nsUri=urn:x`)).status).toBe(200);
});

it('sends no login to another broker', async () => {
  expect((await fetch(at('contracts', 'http://evil.test/ddsr/rest'))).status).toBe(502);
  expect(asked.filter((a) => a.url.startsWith('http://evil.test')).map((a) => a.auth)).toEqual([null]);
});

it('changes tags only with the login of the caller', async () => {
  expect((await fetch(`${at('tags/tag')}&id=x`, { method: 'PUT' })).status).toBe(401);
  expect(asked.filter((a) => a.method === 'PUT').map((a) => a.auth)).toEqual([null]);
});

it('tells the editor the broker, not the login', async () => {
  const text = await (await fetch(`${url}/api/broker-defaults`)).text();
  expect(JSON.parse(text)).toEqual({ url: BROKER, mqttUrl: 'mqtt://mqtt.test:1883' });
});
