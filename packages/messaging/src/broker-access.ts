// The login of this process at its own DDSR broker and its own MQTT broker, from the environment
// (docs/broker-access.md): a bearer token by client credentials, a client certificate for MQTT.
//
// A flow names its broker by URL, and whoever edits a flow may name any URL. So the token goes only
// to URLs below DDSR_BROKER_URL, and the certificate is shown only to the host and port of
// DDSR_MQTT_URL. Every other URL is called as before, without a login; also a provider's REST URL
// (a token for the broker must not reach a provider, which could use it at the broker). The
// exception are the services an operator names in DDSR_SERVICES: their calls carry the token.
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { clientCredentials, type TlsOptions, type TokenSupplier } from '@ddsr/client';
import { connectMessaging, type MqttFlavorPluginOptions } from '@ddsr/transport-mqtt';

export interface BrokerDefaults {
  /** Broker REST base (DDSR_BROKER_URL). */
  url: string;
  /** MQTT broker (DDSR_MQTT_URL). */
  mqttUrl?: string;
}

export interface BrokerAccess {
  /** The broker a new flow gets in the editor. */
  readonly defaults?: BrokerDefaults;
  /** fetch with the token for the configured broker; undefined: no login is configured. */
  readonly fetcher?: typeof fetch;
  /** fetch for calls of services: with the token for those in DDSR_SERVICES; undefined: there are none. */
  readonly serviceFetcher?: typeof fetch;
  /**
   * The name of the certificate (CN): the segment of the reply topics the MQTT broker lets this client
   * read. @ddsr/transport-mqtt writes it with _ for . there, and so must the broker's rule.
   */
  readonly consumer?: string;
  /** The certificate for the configured MQTT broker; undefined for every other URL. */
  tlsFor(url: string): TlsOptions | undefined;
  /** Connects to an MQTT broker, with the certificate where it belongs. */
  readonly clientFactory: NonNullable<MqttFlavorPluginOptions['clientFactory']>;
}

type Env = Record<string, string | undefined>;

const value = (env: Env, name: string): string | undefined => env[name]?.trim() || undefined;

/** A secret as NAME, or as the file NAME_FILE names. */
function secret(env: Env, name: string): string | undefined {
  const file = value(env, `${name}_FILE`);
  if (!file) return value(env, name);
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch (err) {
    throw new Error(`${name}_FILE: ${(err as Error).message}`);
  }
}

/** All or none: the names that are missing when some are given. */
function complete(what: string, given: Record<string, string | undefined>): boolean {
  const missing = Object.entries(given).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length === Object.keys(given).length) return false;
  if (missing.length) throw new Error(`${what}: ${missing.join(', ')} missing`);
  return true;
}

/** Whether a URL is the base or lies below it (same origin, whole path segments). */
export function below(base: string, url: string): boolean {
  let b: URL, u: URL;
  try { b = new URL(base); u = new URL(url); } catch { return false; }
  const path = b.pathname.replace(/\/+$/, '');
  return u.origin === b.origin && (u.pathname === path || u.pathname.startsWith(`${path}/`));
}

/** The fetch that sends the token to the broker and to nothing else; a caller's own Authorization stays. */
export function brokerFetch(base: string, tokens: TokenSupplier, inner: typeof fetch = (...a) => fetch(...a)): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!below(base, url)) return inner(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${await tokens()}`);
    return inner(input, { ...init, headers });
  };
}

/** A service this process may call with its login. */
export interface ServiceAddress {
  /** The address the service announces (or a base of it). */
  announced: string;
  /** Where this process reaches it. */
  target: string;
}

/** DDSR_SERVICES: `announced` or `announced=target`, separated by white space. */
export function parseServices(list: string | undefined): ServiceAddress[] {
  return (list ?? '').split(/\s+/).filter(Boolean).map((entry) => {
    const [announced, target = announced, ...rest] = entry.split('=');
    for (const url of [announced, target]) {
      let u: URL | undefined;
      try { u = new URL(url); } catch { /* below */ }
      if (rest.length || !u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) {
        throw new Error(`DDSR_SERVICES: "${entry}" is not <announced URL>[=<URL to call>]`);
      }
    }
    return { announced, target };
  });
}

/**
 * The fetch for services: a call below an announced address goes to its target, with the token;
 * every other call as it is. A redirect is an error there: it could lead the call elsewhere.
 */
export function serviceFetch(services: ServiceAddress[], tokens: TokenSupplier, inner: typeof fetch = (...a) => fetch(...a)): typeof fetch {
  const trim = (url: string) => new URL(url).href.replace(/\/+$/, '');
  // the longest address first: it is the more exact one
  const known = services.map((s) => ({ announced: trim(s.announced), target: trim(s.target) }))
    .sort((a, b) => b.announced.length - a.announced.length);
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const service = known.find((s) => below(s.announced, url));
    if (!service) return inner(input, init);
    const to = service.target + new URL(url).href.slice(service.announced.length);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${await tokens()}`);
    const request = { ...init, headers, redirect: 'error' as const };
    return input instanceof Request ? inner(new Request(to, input), request) : inner(to, request);
  };
}

/** mqtt.js takes a certificate only with mqtts://; ssl:// and tls:// say the same (Java clients, the portal). */
export const mqttsUrl = (url: string): string => url.replace(/^(ssl|tls):\/\//i, 'mqtts://');

const SECURE = /^(mqtts|ssl|tls):\/\//i;

/** Host and port of a TLS URL, or undefined. */
function secureHost(url: string): string | undefined {
  if (!SECURE.test(url)) return undefined;
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase()}:${u.port || '8883'}`;
  } catch {
    return undefined;
  }
}

function commonName(cert: string): string | undefined {
  return /^CN=(.+)$/m.exec(new X509Certificate(cert).subject)?.[1];
}

/** Reads the login from an environment. Throws when it is there in part, or a file cannot be read. */
export function accessFromEnv(env: Env, inner?: typeof fetch): BrokerAccess {
  const url = value(env, 'DDSR_BROKER_URL');
  const mqttUrl = value(env, 'DDSR_MQTT_URL');

  const login = { DDSR_TOKEN_URI: value(env, 'DDSR_TOKEN_URI'), DDSR_CLIENT_ID: value(env, 'DDSR_CLIENT_ID'), DDSR_CLIENT_SECRET: secret(env, 'DDSR_CLIENT_SECRET') };
  const services = parseServices(value(env, 'DDSR_SERVICES'));
  let fetcher: typeof fetch | undefined;
  let serviceFetcher: typeof fetch | undefined;
  if (complete('login at the DDSR broker', login)) {
    if (!url) throw new Error('login at the DDSR broker: DDSR_BROKER_URL missing (the token goes only there)');
    const tokens = clientCredentials({
      tokenUri: login.DDSR_TOKEN_URI!, clientId: login.DDSR_CLIENT_ID!, clientSecret: login.DDSR_CLIENT_SECRET!,
      scope: value(env, 'DDSR_TOKEN_SCOPE'), fetchFn: inner,
    });
    fetcher = brokerFetch(url, tokens, inner);
    if (services.length) serviceFetcher = serviceFetch(services, tokens, inner);
  } else if (services.length) {
    throw new Error('DDSR_SERVICES: needs the login (DDSR_TOKEN_URI, DDSR_CLIENT_ID, DDSR_CLIENT_SECRET)');
  }

  const files = { DDSR_MQTT_CERT: secret(env, 'DDSR_MQTT_CERT'), DDSR_MQTT_KEY: secret(env, 'DDSR_MQTT_KEY'), DDSR_MQTT_CA: secret(env, 'DDSR_MQTT_CA') };
  let tls: TlsOptions | undefined;
  let host: string | undefined;
  let consumer: string | undefined;
  if (complete('certificate for the MQTT broker', files)) {
    host = secureHost(mqttUrl ?? '');
    if (!host) throw new Error('certificate for the MQTT broker: DDSR_MQTT_URL must be a URL with mqtts://, ssl:// or tls://');
    tls = { cert: files.DDSR_MQTT_CERT, key: files.DDSR_MQTT_KEY, ca: files.DDSR_MQTT_CA };
    consumer = commonName(files.DDSR_MQTT_CERT!);
  }

  const tlsFor = (to: string) => (tls && secureHost(to) === host ? tls : undefined);
  return {
    defaults: url ? { url, ...(mqttUrl ? { mqttUrl } : {}) } : undefined,
    fetcher,
    serviceFetcher,
    consumer,
    tlsFor,
    clientFactory: (to, clientId, _tls, amqp) => connectMessaging(mqttsUrl(to), clientId, tlsFor(to), amqp),
  };
}

let own: BrokerAccess | undefined;

/** The login of this process, read once. One fetcher for all: the catalog caches are shared by fetcher and URL. */
export function brokerAccess(): BrokerAccess {
  return (own ??= accessFromEnv(process.env));
}

/** Forgets the login that was read (tests). */
export function resetBrokerAccess(): void {
  own = undefined;
}
