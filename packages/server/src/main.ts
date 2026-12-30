#!/usr/bin/env node
// Starts the ddsr-flow server locally. DDSR_FLOW_DATA (default ./data), DDSR_FLOW_PORT (1890),
// DDSR_FLOW_HOST (127.0.0.1).
//
// DDSR_BROKER_URL, DDSR_TOKEN_URI, DDSR_CLIENT_ID, DDSR_CLIENT_SECRET(_FILE), DDSR_MQTT_URL,
// DDSR_MQTT_CERT/_KEY/_CA(_FILE): the login at a DDSR broker that asks for one (docs/broker-access.md).
//
// FLOW_SES (default 1): lockdown() of Hardened JavaScript before any other module of the server
// (ses/boot.ts, docs/bundle-store.md §12). Trusted JavaScript bundles of the store then run in their
// own SES compartments. FLOW_SES=0: no lockdown; trusted JavaScript bundles do not start.
// The server modules are imported after the lockdown (dynamic imports: a static import runs first).
import { resolve } from 'node:path';

if (process.env.FLOW_SES !== '0') (await import('./ses/boot.js')).lockdownServer();
const { FlowServer } = await import('./server.js');
// a login that is there in part stops the start, not the first call of a flow
(await import('@ddsr-flow/messaging')).brokerAccess();

const server = new FlowServer({
  dataDir: resolve(process.env.DDSR_FLOW_DATA ?? 'data'),
  port: Number(process.env.DDSR_FLOW_PORT ?? 1890),
  host: process.env.DDSR_FLOW_HOST ?? '127.0.0.1',
  logLevel: process.env.DDSR_FLOW_LOG ?? 'info',
});
const { port } = await server.start();
console.log(`ddsr-flow server on http://${process.env.DDSR_FLOW_HOST ?? "127.0.0.1"}:${port}/ (editor), API under /api${process.env.FLOW_SES !== '0' ? ' (SES lockdown)' : ''}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.stop().then(() => process.exit(0)));
