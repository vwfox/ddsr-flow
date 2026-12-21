// A JavaScript store bundle that brings its own package (.ecore) with a handler: a model made only of
// elements of that package (no instance source, no core engine element) runs in the engine, like a
// model with an element of a WASM bundle; without the bundle it does not.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@ddsr-flow/bundle-trust';
// @ts-expect-error the tools are plain ESM without types
import { publishBundle } from '../../bundle-tools/lib/publish.mjs';
import { FlowServer } from '../src/index.js';

const OWN = '@test/own-package';
const NS = 'http://example.org/flow/own/1.0';

const ECORE = `<?xml version="1.0" encoding="UTF-8"?>
<ecore:EPackage xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" name="own" nsURI="${NS}" nsPrefix="own">
  <eClassifiers xsi:type="ecore:EClass" name="OwnTask" eSuperTypes="flow.ecore#//Task"/>
</ecore:EPackage>`;

const MODEL = `<?xml version="1.0" encoding="UTF-8"?>
<flow:Definitions xmlns:xmi="http://www.omg.org/XMI" xmi:version="2.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:flow="http://eclipse.org/fennec/flow/1.0" xmlns:own="${NS}" id="own" name="own">
  <rootElements xsi:type="flow:Process" id="p">
    <flowElements xsi:type="own:OwnTask" id="t" name="t"/>
  </rootElements>
</flow:Definitions>`;

const work = mkdtempSync(join(tmpdir(), 'ddsr-flow-store-engine-'));
const repoDir = join(work, 'repo');

/** The bundle: own.ecore and a handler for own:OwnTask whose runtime logs when it starts. */
function ownPackage(): string {
  const dir = join(work, 'own');
  mkdirSync(join(dir, 'dist'), { recursive: true });
  mkdirSync(join(dir, 'model'), { recursive: true });
  writeFileSync(join(dir, 'model', 'own.ecore'), ECORE);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: OWN, version: '1.0.0', type: 'module', exports: { './tsm': './dist/tsm.js' } }));
  writeFileSync(join(dir, 'tsm.json'), JSON.stringify({
    id: OWN, name: 'Own package', version: '1.0.0', description: 'own:OwnTask for the tests', provides: [{ id: 'flow.engine.ElementHandler' }],
    permissions: ['engine:handler'], models: ['./model/own.ecore'],
  }));
  writeFileSync(join(dir, 'dist', 'tsm.js'), `import { activateBundle } from '@ddsr-flow/engine-spi';
const bundle = { id: ${JSON.stringify(OWN)}, version: '1.0.0', register: (sink) => sink.register('flow.engine.ElementHandler', {
  classKey: ${JSON.stringify(`${NS}#OwnTask`)},
  compile: (_e, ctx) => ({ start: () => ctx.emit({ type: 'log', name: 'own', message: 'started' }), arrive: () => {} }),
}) };
export function activate(context) { activateBundle(bundle, context.services); }
export function deactivate() {}
`);
  return dir;
}

let keys: { publicKey: string; privateKey: string };
let server: FlowServer | undefined;
let base = '';
const api = (path: string, init?: RequestInit) => fetch(`${base}${path}`, init);
const post = (path: string, body?: unknown) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const logs = async () => ((await (await api('/api/engine')).json()).events as Array<{ type: string; deployment?: string; message?: string }>)
  .filter((e) => e.type === 'log').map((e) => `${e.deployment}:${e.message}`);

beforeAll(async () => {
  keys = await generateKeyPair();
  await publishBundle({ key: keys.privateKey, repo: repoDir, pkg: ownPackage(), version: '1.0.0', repository: 'own', name: 'Own repository' });
  server = new FlowServer({ dataDir: join(work, 'data'), port: 0, logLevel: 'off', catalogCheck: false, editorDir: false, store: { builtinFile: join(work, 'none.json') } });
  base = `http://127.0.0.1:${(await server.start()).port}`;
}, 120_000);
afterAll(async () => {
  await server?.stop();
  rmSync(work, { recursive: true, force: true });
});

describe('a JavaScript store bundle with its own package', () => {
  it('a model only of its elements runs in the engine; without the bundle it does not', async () => {
    expect((await post('/api/bundles/repositories', { url: pathToFileURL(repoDir).href, publicKey: keys.publicKey, trust: 'core' })).status).toBe(200);
    const ok = await post('/api/bundles/install', { id: OWN, grant: ['engine:handler'] });
    expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
    const put = await api('/api/flows/own', { method: 'PUT', headers: { 'content-type': 'application/xml' }, body: MODEL });
    expect((await put.json()).problems).toEqual([]);
    expect(server!.isEngineModel('own')).toBe(true);
    expect((await api('/api/flows/own/deploy', { method: 'POST' })).status).toBe(200);
    await expect.poll(logs).toContain('own:started');
    // stopped: the package is not an engine package any more
    expect((await post(`/api/bundles/${encodeURIComponent(OWN)}/stop`)).status).toBe(200);
    expect(server!.isEngineModel('own')).toBe(false);
  }, 60_000);
});
