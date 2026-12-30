// ddsr-flow server: model store, validation, transformation and deploy. Models with instance
// sources and boxes run in the engine (@ddsr-flow/engine); the others in the embedded Node-RED.
//
// REST (JSON unless noted):
//   GET    /api/health
//   GET    /api/flows                    stored models and whether they are deployed (engine models: running, error);
//                                        the deployed state is kept next to the model (flows/<name>.deployed.json)
//   PUT    /api/flows/:name              body: XMI (application/xml) -> { problems }; the flow model (flows/<name>.xmi,
//                                        the document that is deployed). An old XMI with x/y on the nodes or with
//                                        ddsr:Broker is taken too: positions go into the display model, brokers into the
//                                        binding model
//   GET    /api/flows/:name              XMI of the flow model (no layout)
//   PUT    /api/flows/:name/diagram      body: the display model (flowdi:FlowDiagram, flows/<name>.flowdi) -> { ok }
//   GET    /api/flows/:name/diagram      the display model; 404 when the model has none
//   PUT    /api/flows/:name/binding      body: the binding model (flowbind:FlowBinding, flows/<name>.flowbind: brokers and
//                                        which element uses which) -> { problems }
//   GET    /api/flows/:name/binding      the binding model; 404 when the model has none
//   DELETE /api/flows/:name              removes the model, its display model and its binding model (undeploys it first)
//                                        and the stored states of its state machines (states/<name>.json)
//   GET    /api/flows/:name/problems     validation + catalog check
//   GET    /api/flows/:name/preview      the generated flows.json (Node-RED models only)
//   POST   /api/flows/:name/deploy       validates and deploys -> { problems, nodes }
//   DELETE /api/flows/:name/deploy       undeploys
//   /api/bundles/...                     the bundle store: repositories, available, installed, install, update, stop,
//                                        start, uninstall, files (store/routes.ts; changes only from localhost or with
//                                        DDSR_FLOW_ADMIN_TOKEN)
//   GET    /api/palette                  node types of the runtime with their definitions (red-defs.ts)
//   GET    /api/red/icon?module=&icon=   the icon of a Node-RED node type
//   POST   /api/red/:deployment/inject/:element  the button of an inject node of a deployed engine model
//   POST   /api/modules                  { module, version? } installs a Node-RED module
//   GET    /api/catalog?url=&callBase=   contracts and implementations of a broker
//   GET    /api/contracts?url=&callBase= the same in full: signatures, exceptions, offers, data types
//   GET    /api/catalog/xmi?url=&callBase= the catalog document itself (the editor resolves references with it)
//   GET    /api/models                   the payload models of the server: [{ nsUri, file }] (local Ecore files of
//                                        DDSR_FLOW_MODELS, also subpackages); only for requests from this host
//   GET    /api/models/content?nsUri=&url=  the Ecore (XMI) of a payload model: the local file that defines
//                                        it, else GET <broker url>/models?nsURI= of the broker; 404 when none has it.
//                                        The local file only for requests from this host (the models can have a
//                                        licence that does not allow to give them on); the broker's model for all
//                                        (the broker gives it to everyone anyway; the server can run on another host)
//   GET    /api/tags/tree|of|find|requests?url=…  the tag service of the broker (contract Tags) as JSON;
//   POST   /api/tags/of?url=             the tags of many targets in one request; PUT/DELETE /api/tags/tag,
//                                        /api/tags/assignment, /api/tags/request: changes, passed to the broker.
//                                        All hosts, like save and deploy (see tags.ts)
//   POST   /api/invoke                   one operation of one implementation {broker, contract, operation, implementationId, args}
//   GET    /api/live?url=&callBase=&transport=&mqttUrl=&contract=&implementationId=  the state of one instance (SSE)
//   GET    /api/engine                   engine models: boxes with their active instances, and the latest engine events
//   GET    /api/engine/events?deployment=&type=  engine events as they happen (SSE; the buffered ones first, after
//                                        Last-Event-ID only the newer ones); "event: status" carries the boxes with
//                                        their active instances (at the start and when they change)
//   GET    /api/engine/live?deployment=  live view: running tokens, instances per box with their last known state,
//                                        counters per element, and seq (the newest event in it); token-moved and
//                                        token-ended go through the event stream, but are not buffered (no replay)
//   POST   /api/engine/:deployment/trigger/:element  a manual start: one token -> { token }; 404 not deployed or
//                                        no such element, 409 not a manual start, 422 the value does not fit its type
//   /api/forms…, /api/pages…, /forms/…, /pages/…  forms and pages of the bundle forms (forms.ts): only from this
//                                        host unless DDSR_FLOW_FORMS_LAN=1
//   /rest/…, GET /rest/openapi.json      the REST routes of the running flows (bundle rest, rest.ts): bearer token
//                                        DDSR_FLOW_REST_TOKEN; models of the bundle relational below FLOW_RELATIONAL_DIR
//                                        (default <data>/relational), databases <data>/relational/<name>.sqlite
//   GET    /api/relational/mappings|mapping|proposal  the mapping sets of the bundle relational for the editor:
//                                        the files, the description of one (classes against tables, findings),
//                                        the proposal from its domain (relational.ts)
//   GET    /                             the editor (@ddsr-flow/editor build), when present, with <base href> for
//                                        the prefix it is served below (DDSR_FLOW_BASE_PATH, page.ts)
import http from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import express, { type Request, type Response } from 'express';
import type { EObject } from '@emfts/core';
import { Broker, catalogModel, get, implementationKey, all, liveOperations, servicesPackage, sharedCatalogStore } from '@ddsr-flow/catalog';
import { BINDING_EXT, DIAGRAM_EXT, bindingResolver, brokerFor, hasLegacyBinding, hasLegacyLayout, hasLegacyNamespaces, loadFlow, loadXmi, migrateFlow, type FlowFiles } from '@ddsr-flow/model';
import { toFlows, validate, type Problem, type RedNode } from '@ddsr-flow/m2t';
import { FlowClient, PayloadModels, brokerAccess, localModelText, localModels, modelPathsFromEnv } from '@ddsr-flow/messaging';
import { Engine, EngineValidationError, TriggerError, applyLive, coreRegistry, emptyLive, oracleFromCatalog, usesEngine, validate as validateForEngine, type EngineEvent, type LiveState, type TypeOracle } from '@ddsr-flow/engine';
import { STATE_STORE } from '@ddsr-flow/engine-states';
import { FileStateStore } from '@ddsr-flow/engine-states/file-store';
import { FORMS_HUB, FormsHub, formClassKeys } from '@ddsr-flow/engine-forms';
import { formsRoutes } from './forms.js';
import { basePathOf, sendPage } from './page.js';
import { REST_HUB, RestHub } from '@ddsr-flow/engine-rest';
import { DATABASES, FileMappingSource, FileMaskSource, MAPPING_SOURCE, MASK_SOURCE, SqliteDatabases } from '@ddsr-flow/engine-relational';
import { restRoutes } from './rest.js';
import { relationalRoutes } from './relational.js';
import { loadBundles, type LoadedBundles } from './bundles.js';
import { BundleStore, type StoreOptions } from './store/store.js';
import { storeRoutes } from './store/routes.js';
import { sharedVersions } from './store/shared.js';
import { checkAgainstCatalog } from './catalog-check.js';
import { NodeRedRuntime, type RuntimeOptions } from './runtime.js';
import { NodeRedAdapter, redProblems } from './red-adapter.js';
import { RedDefinitions } from './red-defs.js';
import { TagProxy } from './tags.js';

export interface ServerOptions {
  /** Directory for models (flows/*.xmi), the deployed set and the Node-RED user directory. */
  dataDir: string;
  port?: number;
  host?: string;
  logLevel?: string;
  onLog?: RuntimeOptions['onLog'];
  /** Skip the catalog check (offline tests). */
  catalogCheck?: boolean;
  /** Directory of the editor build; default the dist of @ddsr-flow/editor, false: no editor. */
  editorDir?: string | false;
  /** The prefix the editor is served below, e.g. /api/flow/app behind a gateway that takes it off; default env DDSR_FLOW_BASE_PATH, else ''. */
  basePath?: string;
  /** How the engine bundles (DDSR, Node-RED) are loaded: tsm (default; env FLOW_BUNDLES) or plain. */
  bundles?: 'tsm' | 'plain';
  /** Bundles the server does not load (package name or its last part; env FLOW_BUNDLES_WITHOUT, comma-separated). */
  without?: string[];
  /** Payload models (Ecore files or directories) for GET /api/models; default: env DDSR_FLOW_MODELS. */
  modelPaths?: string[];
  /** The bundle store (docs/bundle-store.md): trust (env FLOW_BUNDLES_TRUST=builtin), the built-in repositories file, fetch (tests), ses (default: the process is locked down), bundleFetch and log (tests). */
  store?: Pick<StoreOptions, 'trust' | 'builtinFile' | 'fetch' | 'now' | 'wasm' | 'ses' | 'bundleFetch' | 'log'>;
  /** The folder of the models of the bundle relational (mapping sets, mask sets, their Ecore files, seed scripts); default env FLOW_RELATIONAL_DIR, else <dataDir>/relational. */
  relationalDir?: string;
  /** The bearer token of the REST routes; default env DDSR_FLOW_REST_TOKEN (none: AUTHENTICATED routes answer 503). */
  restToken?: string;
}

/** A request from this host (loopback); the payload models go only there. */
const fromThisHost = (req: Request) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');

/** The editor build shipped with the workspace, if it was built. */
function defaultEditorDir(): string | undefined {
  try {
    const dir = join(dirname(createRequire(import.meta.url).resolve('@ddsr-flow/editor/package.json')), 'dist');
    return existsSync(join(dir, 'index.html')) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** How many engine events the server keeps (GET /api/engine, replay of the stream). */
const ENGINE_EVENTS = 500;
/** Engine events after which the active instances of the boxes may have changed. */
/** Engine events that go through the stream, but not into the buffer (GET /api/engine, replay). */
const LIVE_ONLY = new Set(['token-moved', 'token-ended']);
const STATUS_EVENTS = new Set(['deployed', 'undeployed', 'activation-started', 'activation-ended', 'instance-added', 'instance-removed']);

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Suffix of the file that marks a model as deployed (next to <name>.xmi). */
const DEPLOYED = '.deployed.json';

export class FlowServer {
  readonly runtime = new NodeRedRuntime();
  /** Definitions of the Node-RED node types (palette, inspector, checks). */
  readonly redDefs = new RedDefinitions(() => this.runtime.nodesApi);
  /** Runs the Node-RED nodes of engine models in the embedded Node-RED. */
  readonly red = new NodeRedAdapter(this.runtime, () => this.runtime.deployChanged(this.flows()));
  /** Executes the models with instance boxes. */
  /** The handlers, connectors, languages and codecs of the engine: the core, then the bundles (start). */
  readonly engineRegistry = coreRegistry();
  /** The bundles, once loaded (start): TSM modules or plain. */
  bundles?: LoadedBundles;
  /** Bundles installed at runtime from signed repositories (docs/bundle-store.md); only with TSM. */
  store?: BundleStore;
  /** The current states of the state machines (bundle states): one JSON file per deployment in <dataDir>/states. */
  get states(): FileStateStore { return (this.stateStore ??= new FileStateStore(join(this.options.dataDir, 'states'))); }
  private stateStore?: FileStateStore;
  /**
   * The forms and pages of the running flows (bundle forms; in memory): the routes of forms.ts use
   * it. An unknown class: the local payload models (DDSR_FLOW_MODELS) are read again (a file added or
   * changed while the server runs). This happens only for a class that is not known yet.
   */
  readonly forms = new FormsHub({
    ensure: (ns) => new PayloadModels({ paths: this.modelPaths() }).ensure(ns),
  });
  private modelPaths(): string[] { return this.options.modelPaths ?? modelPathsFromEnv(); }
  /** The REST routes of the running flows (bundle rest; rest.ts mounts them under /rest). */
  readonly rest = new RestHub({
    token: () => this.options.restToken ?? process.env.DDSR_FLOW_REST_TOKEN,
    ensure: (ns) => new PayloadModels({ paths: this.modelPaths() }).ensure(ns),
  });
  /** The folder of the models of the bundle relational. */
  get relationalDir(): string { return this.options.relationalDir ?? process.env.FLOW_RELATIONAL_DIR ?? join(this.options.dataDir, 'relational'); }
  /** The databases of the bundle relational: SQLite files <dataDir>/relational/<name>.sqlite (or FLOW_RELATIONAL_DB). */
  get databases(): SqliteDatabases { return (this.sqlite ??= new SqliteDatabases({ dir: join(this.options.dataDir, 'relational'), seedDir: this.relationalDir })); }
  private sqlite?: SqliteDatabases;
  readonly engine = new Engine({
    registry: this.engineRegistry, onEvent: (e) => this.engineEvent(e), services: (id) => this.bundles?.service(id),
  });
  /** The latest engine events (for GET /api/engine and the replay of the stream), with a sequence number. */
  private readonly engineEvents: Array<EngineEvent & { seq: number }> = [];
  private engineSeq = 0;
  /** Identifies this run of the server in the event stream (sequence numbers start again after a restart). */
  private readonly boot = Date.now();
  /** Listeners of GET /api/engine/events. */
  private readonly engineListeners = new Set<(e: EngineEvent & { seq: number }) => void>();
  /** The live view of each deployed engine model (GET /api/engine/live), from its events. */
  private readonly live = new Map<string, LiveState>();
  private readonly brokers = new Map<string, Broker>();
  /** The tag service of the brokers for the editor (GET/PUT/DELETE /api/tags/…). */
  readonly tags = new TagProxy();
  /** Clients for calls from the editor (REST or MQTT, per broker settings). */
  private readonly clients = new Map<string, FlowClient>();
  private readonly deployed = new Set<string>();
  private http?: http.Server;

  constructor(readonly options: ServerOptions) {}

  private get flowsDir() { return join(this.options.dataDir, 'flows'); }
  private file(name: string) { return join(this.flowsDir, `${name}.xmi`); }
  /** The display model of a flow (layout only; never deployed). */
  private diagramFile(name: string) { return join(this.flowsDir, `${name}${DIAGRAM_EXT}`); }

  /** The binding model of a flow (brokers; deployed with the flow model, never shown). */
  private bindingFile(name: string) { return join(this.flowsDir, `${name}${BINDING_EXT}`); }

  private read(file: string): string | undefined {
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  }

  /**
   * Stores a flow model. An XMI in an old format is split: x/y on the nodes (before .flowdi) go into
   * the display model, ddsr:Broker and the broker of the DDSR elements (before .flowbind) into the
   * binding model, each merged with the stored one.
   */
  private writeModel(name: string, xmi: string): void {
    let texts;
    try {
      texts = migrateFlow(xmi, name, { flowdi: this.read(this.diagramFile(name)), flowbind: this.read(this.bindingFile(name)) });
    } catch {
      texts = migrateFlow(xmi, name); // stored documents that do not fit: start new ones
    }
    if (texts) {
      writeFileSync(this.diagramFile(name), texts.flowdi);
      writeFileSync(this.bindingFile(name), texts.flowbind);
    }
    writeFileSync(this.file(name), texts?.xmi ?? xmi);
  }

  /**
   * Moves positions and brokers of a stored flow model in an old format into their own documents,
   * and the classes of instances, operators and codecs of its documents into their packages after
   * the split of flow.ecore (once).
   */
  private migrate(name: string): boolean {
    const xmi = readFileSync(this.file(name), 'utf8');
    const layout = hasLegacyLayout(xmi);
    const binding = hasLegacyBinding(xmi);
    const namespaces = [xmi, this.read(this.diagramFile(name)), this.read(this.bindingFile(name))].some((t) => hasLegacyNamespaces(t));
    if (!layout && !binding && !namespaces) return false;
    this.writeModel(name, xmi);
    if (layout) console.log(`flow ${name}: positions moved into ${name}${DIAGRAM_EXT}`);
    if (binding) console.log(`flow ${name}: brokers moved into ${name}${BINDING_EXT}`);
    if (namespaces) console.log(`flow ${name}: classes moved into the packages instances, operators, codecs`);
    return true;
  }

  private migrateSafe(name: string): void {
    try { this.migrate(name); } catch (err) { console.error(`flow ${name} not migrated: ${(err as Error).message}`); }
  }
  /** The deployed state of a model, next to it: present = deployed (also over a restart). */
  private deployedMarker(name: string) { return join(this.flowsDir, `${name}${DEPLOYED}`); }

  private setDeployed(name: string, on: boolean): void {
    if (on) {
      this.deployed.add(name);
      writeFileSync(this.deployedMarker(name), JSON.stringify({ deployedAt: new Date().toISOString() }));
    } else {
      this.deployed.delete(name);
      rmSync(this.deployedMarker(name), { force: true });
    }
  }

  /** Older data directories keep the deployed models in one list (deployed.json): move it to the models. */
  private migrateDeployedList(): void {
    const list = join(this.options.dataDir, 'deployed.json');
    if (!existsSync(list)) return;
    try {
      for (const n of JSON.parse(readFileSync(list, 'utf8')) as string[]) if (NAME.test(n) && existsSync(this.file(n))) this.setDeployed(n, true);
      rmSync(list);
    } catch (err) {
      console.error(`deployed.json not read: ${(err as Error).message}`);
    }
  }

  private isEngineModelSafe(name: string): boolean {
    try { return this.isEngineModel(name); } catch { return false; }
  }

  /** Why a deployed engine model does not run (it is tried again), by name. */
  private readonly engineErrors = new Map<string, string>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();

  /** Starts a deployed engine model at the start of the server; when it fails, again later (5 s, doubling up to 1 min). */
  private async startEngineModel(name: string, delay = 5000): Promise<void> {
    this.retries.delete(name);
    if (!this.deployed.has(name)) return;
    try {
      await this.deployToEngine(name);
      this.engineErrors.delete(name);
    } catch (err) {
      const message = (err as Error).message;
      this.engineErrors.set(name, message);
      console.error(`engine model ${name} not started (again in ${delay / 1000} s): ${message}`);
      this.retries.set(name, setTimeout(() => void this.startEngineModel(name, Math.min(delay * 2, 60_000)), delay));
    }
  }

  private bundleTimer?: ReturnType<typeof setTimeout>;
  private bundleWork: Promise<void> = Promise.resolve();

  /** A bundle started or stopped (TSM service events): follow it once the events of the moment are in. */
  private bundlesChanged(): void {
    if (this.bundleTimer) return;
    this.bundleTimer = setTimeout(() => {
      this.bundleTimer = undefined;
      this.bundleWork = this.bundleWork.then(() => this.followBundles()).catch((err) => console.error(`bundles: ${(err as Error).message}`));
    }, 0);
  }

  /** Resolves when the server has followed the bundle changes so far (tests). */
  async bundlesFollowed(): Promise<void> {
    while (this.bundleTimer) await new Promise((r) => setTimeout(r, 1));
    await this.bundleWork;
  }

  /**
   * After a bundle started or stopped: a running engine model that needs a service that is gone
   * (no handler, connector or language) stops and shows the validation error; it stays deployed.
   * A deployed model that does not run and is valid again starts.
   */
  private async followBundles(): Promise<void> {
    const running = new Set(this.engine.names());
    for (const name of [...this.deployed].sort()) {
      if (!this.isEngineModelSafe(name)) continue;
      let errors: Problem[];
      try {
        errors = validateForEngine(this.model(name) as never, { registry: this.engineRegistry }).filter((p) => p.severity === 'error');
      } catch {
        continue;
      }
      const message = errors.map((p) => `${p.element}: ${p.message}`).join('; ');
      if (running.has(name) && errors.length) {
        await this.engine.undeploy(name);
        this.cancelRetry(name);
        this.engineErrors.set(name, message);
        console.warn(`engine model ${name} stopped (a bundle went): ${message}`);
      } else if (!running.has(name) && errors.length) {
        this.engineErrors.set(name, message);
      } else if (!running.has(name)) {
        clearTimeout(this.retries.get(name));
        console.log(`engine model ${name}: its bundles are there again, starting`);
        await this.startEngineModel(name);
      }
    }
  }

  private cancelRetry(name: string): void {
    clearTimeout(this.retries.get(name));
    this.retries.delete(name);
    this.engineErrors.delete(name);
  }

  broker(url: string, callBase?: string): Broker {
    const key = `${url}|${callBase ?? ''}`;
    let b = this.brokers.get(key);
    if (!b) this.brokers.set(key, (b = new Broker({ url, callBase, fetcher: brokerAccess().serviceFetcher, store: sharedCatalogStore({ url, fetcher: brokerAccess().fetcher }) })));
    return b;
  }

  /** A client for calls from the editor; one per broker and its settings. */
  client(b: { url: string; callBase?: string; transport?: string; mqttUrl?: string }): FlowClient {
    const transport = b.transport === 'MESSAGING' ? 'MESSAGING' : 'REST';
    const key = [b.url, b.callBase ?? '', transport, b.mqttUrl ?? ''].join('|');
    let c = this.clients.get(key);
    if (!c) {
      c = new FlowClient({ url: b.url, callBase: b.callBase || undefined, transport, mqttUrl: b.mqttUrl || undefined, events: 'none', originLabel: 'ddsr-flow-editor' });
      this.clients.set(key, c);
    }
    return c;
  }

  /** The options of the bundle store: FLOW_BUNDLES_TRUST=builtin allows only the built-in repositories. */
  private storeOptions(): Pick<StoreOptions, 'trust' | 'builtinFile' | 'fetch' | 'now' | 'wasm'> & { trust: 'all' | 'builtin' } {
    return { ...this.options.store, trust: this.options.store?.trust ?? (process.env.FLOW_BUNDLES_TRUST === 'builtin' ? 'builtin' : 'all') };
  }

  async start(): Promise<{ port: number }> {
    mkdirSync(this.flowsDir, { recursive: true });
    const app = express();
    const editor = this.options.editorDir === false ? undefined : this.options.editorDir ?? defaultEditorDir();
    // before the other body parsers: the forms have their own limit
    const basePath = basePathOf(this.options.basePath ?? process.env.DDSR_FLOW_BASE_PATH);
    formsRoutes(app, { hub: () => this.forms, editorDir: () => editor, modelPaths: () => this.modelPaths(), basePath });
    // the REST routes of the flows: own limit, the body is read after the access check
    restRoutes(app, { hub: () => this.rest });
    relationalRoutes(app, { dir: () => this.relationalDir });
    app.use(express.text({ type: ['application/xml', 'text/xml', 'text/plain'], limit: '5mb' }));
    app.use(express.json({ limit: '1mb' }));
    this.routes(app);
    if (editor) {
      // the editor's page with <base href> for the prefix (page.ts); the assets as they are
      const index = join(editor, 'index.html');
      app.get(['/', '/index.html'], (_req, res, next) => (existsSync(index) ? sendPage(res, index, basePath) : next()));
      app.use(express.static(editor, { index: false }));
    }
    this.http = http.createServer(app);
    await this.runtime.start(this.http, { userDir: join(this.options.dataDir, 'node-red'), logLevel: this.options.logLevel, onLog: this.options.onLog });
    const mode = this.options.bundles ?? (process.env.FLOW_BUNDLES === 'plain' ? 'plain' : 'tsm');
    const without = this.options.without ?? process.env.FLOW_BUNDLES_WITHOUT?.split(',') ?? [];
    const relational = this.relationalDir;
    this.bundles = await loadBundles(this.engineRegistry, {
      mode, red: this.red, without, services: {
        [STATE_STORE]: this.states, [FORMS_HUB]: this.forms, [REST_HUB]: this.rest,
        [MAPPING_SOURCE]: new FileMappingSource(relational), [MASK_SOURCE]: new FileMaskSource(relational), [DATABASES]: this.databases,
      },
    });
    if (this.bundles.reason) console.warn(`engine bundles without TSM (${this.bundles.reason})`);
    for (const b of this.bundles.skipped) console.warn(b.reason);
    this.bundles.onChange(() => this.bundlesChanged());
    if (this.bundles.mode === 'tsm') {
      this.store = new BundleStore({ dataDir: this.options.dataDir, bundles: this.bundles, followed: () => this.bundlesFollowed(), ...this.storeOptions() });
      await this.store.init().catch((err) => console.error(`bundle store: ${(err as Error).message}`));
    }
    // The deployed state lives next to each model (flows/<name>.deployed.json) and is changed only
    // by deploy, undeploy and delete; a model that does not start stays deployed and is tried again.
    this.migrateDeployedList();
    // models in an old format: x/y move into <name>.flowdi, brokers into <name>.flowbind
    for (const f of readdirSync(this.flowsDir)) if (f.endsWith('.xmi') && NAME.test(f.slice(0, -4))) this.migrateSafe(f.slice(0, -4));
    for (const f of readdirSync(this.flowsDir)) {
      const n = f.endsWith(DEPLOYED) ? f.slice(0, -DEPLOYED.length) : undefined;
      if (n && existsSync(this.file(n))) this.deployed.add(n);
    }
    if (this.deployed.size) {
      await this.redeploy().catch((err) => console.error(`Node-RED models not started: ${(err as Error).message}`));
      for (const n of [...this.deployed].sort()) if (this.isEngineModelSafe(n)) await this.startEngineModel(n);
    }
    await new Promise<void>((r) => this.http!.listen(this.options.port ?? 1890, this.options.host ?? '127.0.0.1', r));
    const address = this.http.address();
    return { port: typeof address === 'object' && address ? address.port : 0 };
  }

  async stop(): Promise<void> {
    for (const t of this.retries.values()) clearTimeout(t);
    this.retries.clear();
    clearTimeout(this.bundleTimer);
    this.bundleTimer = undefined;
    await this.bundleWork;
    await this.engine.close();
    await this.sqlite?.close();
    await this.bundles?.close();
    await this.store?.close();
    for (const c of this.clients.values()) await c.close().catch(() => undefined);
    this.clients.clear();
    await this.runtime.stop();
    // close() waits for every open connection; the editor keeps SSE streams (/api/live) open for
    // as long as it runs, so end them, or the process never exits on SIGTERM.
    await new Promise<void>((r) => {
      if (!this.http) return r();
      this.http.close(() => r());
      this.http.closeAllConnections();
    });
  }

  /**
   * A stored flow: the flow model (what is deployed, no layout) with its binding model in one
   * resource set (brokerFor finds the broker of an element); with the display model when asked
   * (the Node-RED flows: the nodes keep their places in Node-RED).
   */
  flow(name: string, layout = false): FlowFiles {
    servicesPackage(); // an own contract (DdsrProvider.ownContract) is a services:ServiceInterface
    const xmi = readFileSync(this.file(name), 'utf8');
    const flowbind = this.read(this.bindingFile(name));
    const flowdi = layout ? this.read(this.diagramFile(name)) : undefined;
    try {
      return loadFlow(xmi, flowdi, { name, flowbind });
    } catch (err) {
      if (!flowdi && !flowbind) throw err;
      return loadFlow(xmi, undefined, { name, flowbind }); // a display model that does not fit
    }
  }

  /** The model of a stored flow: the flow model (its binding model in the same resource set), no layout. */
  model(name: string): EObject {
    return this.flow(name).defs;
  }

  /** The model with its display model (for the Node-RED flows: the nodes keep their places in Node-RED). */
  private modelWithLayout(name: string): EObject {
    return this.flow(name, true).defs;
  }

  /** Deploys a stored engine model: the flow model plus its binding model (resolver of the brokers). */
  private async deployToEngine(name: string): Promise<Problem[]> {
    const files = this.flow(name);
    return this.engine.deploy(files.defs as never, name, bindingResolver(files.binding));
  }

  /** True when the stored model has instance sources or boxes, or an element of a WASM bundle: the engine runs it. */
  isEngineModel(name: string): boolean {
    const model = this.model(name);
    if (usesEngine(model)) return true;
    const wasm = this.store?.wasmClasses();
    if (!wasm?.size) return false;
    return [model, ...model.eAllContents()].some((o) => wasm.has(`${o.eClass().getEPackage()?.getNsURI() ?? ''}#${o.eClass().getName() ?? ''}`));
  }

  private engineEvent(event: EngineEvent): void {
    const e = { ...event, seq: ++this.engineSeq };
    if (!this.live.has(e.deployment)) this.live.set(e.deployment, emptyLive(e.deployment));
    applyLive(this.live.get(e.deployment)!, e);
    if (e.type === 'undeployed') this.live.delete(e.deployment);
    // a failure of a token that a form started ends the wait of its submitter
    this.forms.engineEvent(e);
    // the same for a token of a REST request (failure, end without an answer, undeploy)
    this.rest.engineEvent(e);
    // the tokens are many: not buffered (the live view starts from GET /api/engine/live)
    if (!LIVE_ONLY.has(e.type)) this.engineEvents.push(e);
    if (this.engineEvents.length > ENGINE_EVENTS) this.engineEvents.splice(0, this.engineEvents.length - ENGINE_EVENTS);
    const where = `${e.deployment}${e.box ? `/${e.box}` : ''}${e.instance ? ` [${e.instance}]` : ''}`;
    if (e.type === 'unhandled') console.warn(`engine ${where}: ${e.message}`);
    if (e.type === 'triggered') console.log(`triggered ${where} ${e.name ?? e.element ?? ''}: ${JSON.stringify(e.value)} (${e.token})`);
    if (e.type === 'log') {
      const line = `log ${String(e.level ?? 'info').toUpperCase().padEnd(5)} ${where} ${e.name ?? e.element ?? ''}: ${e.message ?? ''}`;
      (e.level === 'error' ? console.error : e.level === 'warn' ? console.warn : console.log)(line);
    }
    for (const l of this.engineListeners) l(e);
  }

  /** Types of the contracts the instance sources of a model use, from the catalogs of their brokers. */
  private async typesOf(defs: EObject): Promise<{ types?: TypeOracle; problems: Problem[] }> {
    const problems: Problem[] = [];
    const oracles: TypeOracle[] = [];
    const urls = new Map<string, { url: string; callBase?: string }>();
    for (const o of defs.eAllContents()) {
      if (o.eClass().getName() !== 'DdsrInstanceSource') continue;
      const b = brokerFor(o) as unknown as EObject | undefined;
      const url = get(b, 'url') as string | undefined;
      if (url) urls.set(`${url}|${get(b, 'callBase') ?? ''}`, { url, callBase: get(b, 'callBase') || undefined });
    }
    for (const { url, callBase } of urls.values()) {
      try {
        oracles.push(oracleFromCatalog(catalogModel(await this.broker(url, callBase).catalog())));
      } catch (err) {
        problems.push({ severity: 'warning', element: url, message: `catalog of ${url} not readable, types not checked: ${(err as Error).message}` });
      }
    }
    if (!oracles.length) return { problems };
    return { problems, types: { contract: (n) => oracles.map((o) => o.contract(n)).find(Boolean) } };
  }

  async problems(name: string): Promise<Problem[]> {
    let defs = this.model(name);
    // the classes of forms and pages: their packages (local payload models) first, so that the fields are checked
    const keys = formClassKeys(defs);
    if (keys.length) {
      for (const key of keys) await this.forms.ensureClass(key);
      defs = this.model(name);
    }
    if (usesEngine(defs)) {
      const red = [...defs.eAllContents()].some((o) => o.eClass().getName() === 'RedTask') ? redProblems(defs, await this.redDefs.all()) : [];
      if (this.options.catalogCheck === false) return [...validateForEngine(defs as never, { registry: this.engineRegistry }), ...red];
      const { types, problems } = await this.typesOf(defs);
      return [...validateForEngine(defs as never, { types, registry: this.engineRegistry }), ...red, ...problems];
    }
    const own = validate(defs as never);
    if (own.some((p) => p.severity === 'error') || this.options.catalogCheck === false) return own;
    return [...own, ...(await checkAgainstCatalog(defs, (u, c) => this.broker(u, c)))];
  }

  /** Flows of all deployed Node-RED models and the Node-RED pieces of the engine models, in one Node-RED configuration. */
  private flows(): RedNode[] {
    return [...[...this.deployed].sort().filter((n) => !this.isEngineModel(n)).flatMap((n) => toFlows(this.modelWithLayout(n) as never)), ...(this.red.flows() as RedNode[])];
  }

  private async redeploy(): Promise<number> {
    const flows = this.flows();
    await this.runtime.deploy(flows);
    return flows.length;
  }

  async deploy(name: string): Promise<{ problems: Problem[]; nodes?: number; engine?: boolean }> {
    const problems = await this.problems(name);
    if (problems.some((p) => p.severity === 'error')) return { problems };
    if (this.isEngineModel(name)) {
      // The engine replaces a deployed model of the same name; Node-RED is not touched.
      try {
        await this.deployToEngine(name);
      } catch (err) {
        if (err instanceof EngineValidationError) return { problems: err.problems };
        throw err;
      }
      this.cancelRetry(name);
      this.setDeployed(name, true);
      return { problems, nodes: 0, engine: true };
    }
    const before = this.deployed.has(name);
    this.deployed.add(name);
    try {
      const nodes = await this.redeploy();
      this.setDeployed(name, true);
      return { problems, nodes };
    } catch (err) {
      if (!before) this.deployed.delete(name);
      throw err;
    }
  }

  async undeploy(name: string): Promise<void> {
    this.cancelRetry(name);
    if (await this.engine.undeploy(name)) {
      this.setDeployed(name, false);
      return;
    }
    const was = this.deployed.has(name);
    this.setDeployed(name, false);
    if (was && !this.isEngineModelSafe(name)) await this.redeploy();
  }

  private routes(app: express.Express) {
    const named = (fn: (name: string, req: Request, res: Response) => Promise<unknown> | unknown) =>
      async (req: Request, res: Response) => {
        const name = String(req.params.name);
        if (!NAME.test(name)) return res.status(400).json({ error: 'invalid flow name' });
        try {
          await fn(name, req, res);
        } catch (err) {
          if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
        }
      };
    const exists = (name: string, res: Response) => {
      if (existsSync(this.file(name))) return true;
      res.status(404).json({ error: `no flow ${name}` });
      return false;
    };

    app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
    // the bundle store (docs/bundle-store.md): repositories, install, stop, start, uninstall, update
    storeRoutes(app, () => this.store, () => ({ trust: this.storeOptions().trust, reason: this.bundles && this.bundles.mode !== 'tsm' ? 'the server loads its bundles without TSM' : undefined }));
    // the engine bundles the server has: the editor loads their editor parts (palette, inspector, validation)
    app.get('/api/bundles', async (_req, res) => {
      try {
        // skipped: bundles not loaded because a bundle they need is missing (with the reason)
        // installed bundles (store): their editor part as a checked file of this server, and the shared libraries
        const bundles = (await this.bundles?.info()) ?? [];
        res.json({ mode: this.bundles?.mode ?? 'plain', bundles: this.store?.decorate(bundles) ?? bundles, skipped: this.bundles?.skipped ?? [], ...(this.store ? { shared: sharedVersions() } : {}) });
      } catch (err) { res.status(500).json({ error: (err as Error).message }); }
    });
    app.get('/api/flows', (_req, res) => {
      const names = readdirSync(this.flowsDir).filter((f) => f.endsWith('.xmi')).map((f) => f.slice(0, -4)).sort();
      // a deployed engine model also says whether it runs now (and why not, while it is tried again)
      const running = new Set(this.engine.names());
      res.json(names.map((name) => {
        const deployed = this.deployed.has(name);
        if (!deployed || !this.isEngineModelSafe(name)) return { name, deployed };
        const error = this.engineErrors.get(name);
        return { name, deployed, engine: true, running: running.has(name), ...(error ? { error } : {}) };
      }));
    });
    app.put('/api/flows/:name', named(async (name, req, res) => {
      if (typeof req.body !== 'string' || !req.body.trim()) return res.status(400).json({ error: 'body must be XMI (application/xml)' });
      try {
        servicesPackage();
        const [defs] = loadXmi(req.body);
        if (!defs || defs.eClass().getName() !== 'Definitions') throw new Error('root must be flow:Definitions');
      } catch (err) {
        return res.status(400).json({ error: `not a flow model: ${(err as Error).message}` });
      }
      this.writeModel(name, req.body);
      res.json({ problems: await this.problems(name) });
    }));
    app.get('/api/flows/:name', named((name, _req, res) => {
      if (!exists(name, res)) return;
      this.migrateSafe(name); // a file copied in by hand in the old format
      res.type('application/xml').send(readFileSync(this.file(name), 'utf8'));
    }));
    app.get('/api/flows/:name/diagram', named((name, _req, res) => {
      if (!exists(name, res)) return;
      this.migrateSafe(name);
      if (!existsSync(this.diagramFile(name))) return res.status(404).json({ error: `${name} has no display model` });
      res.type('application/xml').send(readFileSync(this.diagramFile(name), 'utf8'));
    }));
    app.put('/api/flows/:name/diagram', named((name, req, res) => {
      if (!exists(name, res)) return;
      if (typeof req.body !== 'string' || !req.body.trim()) return res.status(400).json({ error: 'body must be XMI (application/xml)' });
      try {
        servicesPackage();
        loadFlow(readFileSync(this.file(name), 'utf8'), req.body, { name });
      } catch (err) {
        return res.status(400).json({ error: `not a display model: ${(err as Error).message}` });
      }
      writeFileSync(this.diagramFile(name), req.body);
      res.json({ ok: true });
    }));
    app.get('/api/flows/:name/binding', named((name, _req, res) => {
      if (!exists(name, res)) return;
      this.migrateSafe(name);
      if (!existsSync(this.bindingFile(name))) return res.status(404).json({ error: `${name} has no binding model` });
      res.type('application/xml').send(readFileSync(this.bindingFile(name), 'utf8'));
    }));
    app.put('/api/flows/:name/binding', named(async (name, req, res) => {
      if (!exists(name, res)) return;
      if (typeof req.body !== 'string' || !req.body.trim()) return res.status(400).json({ error: 'body must be XMI (application/xml)' });
      this.migrateSafe(name); // an old flow model: its brokers first, so the new binding model wins
      try {
        servicesPackage();
        loadFlow(readFileSync(this.file(name), 'utf8'), undefined, { name, flowbind: req.body });
      } catch (err) {
        return res.status(400).json({ error: `not a binding model: ${(err as Error).message}` });
      }
      writeFileSync(this.bindingFile(name), req.body);
      res.json({ problems: await this.problems(name) });
    }));
    app.delete('/api/flows/:name', named(async (name, _req, res) => {
      if (!exists(name, res)) return;
      await this.undeploy(name);
      rmSync(this.file(name));
      rmSync(this.diagramFile(name), { force: true });
      rmSync(this.bindingFile(name), { force: true });
      await this.states.remove(name);
      res.json({ ok: true });
    }));
    app.get('/api/flows/:name/problems', named(async (name, _req, res) => {
      if (exists(name, res)) res.json(await this.problems(name));
    }));
    app.get('/api/flows/:name/preview', named((name, _req, res) => {
      if (!exists(name, res)) return;
      if (this.isEngineModel(name)) return res.status(409).json({ error: `${name} has instance boxes: the engine runs it, there is no Node-RED flow` });
      res.json(toFlows(this.modelWithLayout(name) as never));
    }));
    app.get('/api/engine', (_req, res) => {
      res.json({ deployments: this.engine.status(), events: this.engineEvents.slice(-200).map(({ seq: _seq, ...e }) => e) });
    });
    // Engine events as they happen (server-sent events). Filter: deployment, type (comma separated).
    // Each event has an id (its sequence number): after a reconnect (Last-Event-ID) only newer
    // events are replayed. "event: status" carries the deployments (boxes, active instances).
    app.get('/api/engine/events', (req, res) => {
      const q = req.query as Record<string, string | undefined>;
      const types = q.type ? new Set(q.type.split(',').map((t) => t.trim()).filter(Boolean)) : undefined;
      const match = (e: EngineEvent) => (!q.deployment || e.deployment === q.deployment) && (!types || types.has(e.type));
      // a Last-Event-ID beyond the newest event is from before a restart of the server: replay all
      const last = Number(req.headers['last-event-id'] ?? q.after ?? 0) || 0;
      const after = last > this.engineSeq ? 0 : last;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.flushHeaders();
      let statusTimer: ReturnType<typeof setTimeout> | undefined;
      const status = () => {
        statusTimer = undefined;
        const deployments = this.engine.status().filter((d) => !q.deployment || d.name === q.deployment);
        res.write(`event: status\ndata: ${JSON.stringify({ boot: this.boot, deployments })}\n\n`);
      };
      const send = (e: EngineEvent & { seq: number }) => {
        if (match(e)) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
        // a burst of activations: one status message
        if (STATUS_EVENTS.has(e.type) && (!q.deployment || e.deployment === q.deployment) && !statusTimer) statusTimer = setTimeout(status, 100);
      };
      res.write('retry: 2000\n\n');
      status();
      for (const e of this.engineEvents) if (e.seq > after && match(e)) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      this.engineListeners.add(send);
      const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
      req.on('close', () => {
        this.engineListeners.delete(send);
        clearInterval(keepAlive);
        clearTimeout(statusTimer);
      });
    });
    // The live view of the deployed engine models (one with ?deployment=): the start for the editor,
    // then the event stream (events with a seq greater than the seq here).
    app.get('/api/engine/live', (req, res) => {
      const q = req.query as Record<string, string | undefined>;
      const running = new Set(this.engine.names());
      const deployments = [...running].filter((n) => !q.deployment || n === q.deployment).map((n) => this.live.get(n) ?? emptyLive(n));
      res.json({ boot: this.boot, seq: this.engineSeq, deployments });
    });
    // A manual start of a deployed engine model (the button on the node): one token with its value.
    app.post('/api/engine/:deployment/trigger/:element', async (req, res) => {
      const { deployment, element } = req.params;
      try {
        res.json({ token: await this.engine.trigger(deployment, element) });
      } catch (err) {
        if (!(err instanceof TriggerError)) return res.status(500).json({ error: (err as Error).message });
        const status = err.code === 'not-manual' ? 409 : err.code === 'value' ? 422 : 404;
        res.status(status).json({ error: err.message, code: err.code });
      }
    });
    app.post('/api/flows/:name/deploy', named(async (name, _req, res) => {
      if (!exists(name, res)) return;
      const result = await this.deploy(name);
      res.status(result.nodes === undefined ? 422 : 200).json(result);
    }));
    app.delete('/api/flows/:name/deploy', named(async (name, _req, res) => {
      await this.undeploy(name);
      res.json({ ok: true });
    }));
    app.get('/api/palette', async (_req, res) => {
      try {
        res.json((await this.redDefs.all()).filter((d) => d.type !== 'flow-call-in' && d.type !== 'flow-call-out'));
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    });
    app.get('/api/red/icon', async (req, res) => {
      const name = String(req.query.icon ?? '');
      try {
        const icon = await this.runtime.nodesApi.getIcon({ module: String(req.query.module ?? ''), icon: name });
        if (!icon) return res.status(404).end();
        res.type(name.endsWith('.svg') ? 'image/svg+xml' : 'image/png').set('cache-control', 'max-age=3600').send(icon);
      } catch {
        res.status(404).end();
      }
    });
    // The button of an inject node in a deployed engine model: Node-RED makes its message (runtime API).
    app.post('/api/red/:name/inject/:element', named((name, req, res) => {
      const r = this.red.inject(name, String(req.params.element));
      if (r === 'ok') return res.json({ ok: true });
      res.status(r === 'not-deployed' ? 404 : 400).json({ error: r === 'not-deployed' ? `${req.params.element} does not run in ${name} (not deployed?)` : `${req.params.element} is not an inject node` });
    }));
    app.post('/api/modules', async (req, res) => {
      const { module, version } = (req.body ?? {}) as { module?: string; version?: string };
      if (!module || !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(module)) return res.status(400).json({ error: 'invalid module name' });
      try {
        res.json(await this.runtime.install(module, version));
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    });
    app.get('/api/catalog', async (req, res) => {
      const url = String(req.query.url ?? '');
      if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'url must be an http(s) broker URL' });
      try {
        // refresh: read the catalog again (the editor's live list of instances)
        const catalog = await this.broker(url, req.query.callBase ? String(req.query.callBase) : undefined).catalog(!!req.query.refresh);
        res.json({
          contracts: catalog.contracts.map((c) => ({
            name: get(c, 'name'), version: get(c, 'version'), description: get(c, 'description'),
            operations: all(c, 'operations').map((o) => get(o, 'name')),
          })),
          implementations: catalog.implementations.map((i) => ({
            implementationId: implementationKey(i), name: get(i, 'name'),
            // the provider: with the contract the key of the implementation at the tag service
            provider: i.eContainer()?.eClass().getName() === 'ServiceProvider' ? get(i.eContainer()!, 'name') : undefined,
            contracts: all(i, 'serviceInterfaces').map((c) => get(c, 'name')),
          })),
        });
      } catch (err) {
        res.status(502).json({ error: (err as Error).message });
      }
    });
    // A call of one operation of one implementation, from the editor (an instance triggered by hand).
    app.post('/api/invoke', async (req, res) => {
      const { broker, contract, operation, implementationId, args } = (req.body ?? {}) as {
        broker?: { url?: string; callBase?: string; transport?: string; mqttUrl?: string };
        contract?: string; operation?: string; implementationId?: string; args?: Record<string, unknown>;
      };
      if (!broker?.url || !/^https?:\/\//.test(broker.url)) return res.status(400).json({ error: 'broker.url must be an http(s) broker URL' });
      if (!contract || !operation || !implementationId) return res.status(400).json({ error: 'contract, operation and implementationId are needed' });
      if (/[*,]/.test(implementationId)) return res.status(400).json({ error: 'one implementation only (no pattern)' });
      try {
        const results = await this.client(broker as { url: string }).invoke(contract, operation, implementationId, args ?? {});
        res.json({ results });
      } catch (err) {
        const e = err as Error & { exception?: string; exceptionType?: string };
        res.status(e.exception ? 409 : 502).json({ error: e.message, exception: e.exception, exceptionType: e.exceptionType });
      }
    });
    // The state of one instance as it changes (server-sent events): whether it is registered,
    // the results of its reading operations (polled, and again after every push) and the values
    // of its BROADCAST/STREAM operations (pushed). Only operations that read are called
    // (liveOperations): never toggle() and the like.
    app.get('/api/live', async (req, res) => {
      const q = req.query as Record<string, string | undefined>;
      const url = q.url ?? '';
      const contract = q.contract ?? '';
      const id = q.implementationId ?? '';
      if (!/^https?:\/\//.test(url) || !contract || !id || /[*,]/.test(id)) {
        return res.status(400).json({ error: 'url, contract and one implementationId (no pattern) are needed' });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (event: Record<string, unknown>) => { if (!closed) res.write(`data: ${JSON.stringify({ ...event, at: Date.now() })}\n\n`); };
      const client = this.client({ url, callBase: q.callBase, transport: q.transport, mqttUrl: q.mqttUrl });
      const rest = this.broker(url, q.callBase);
      const last = new Map<string, string>();
      let closed = false;
      let registered: boolean | undefined;
      let ops: { reads: string[]; pushes: string[] } | undefined;
      let subs: Array<{ close(): void }> = [];
      let reading = false;
      const value = (operation: string, v: unknown, source: 'read' | 'push') => {
        const text = JSON.stringify(v ?? null);
        if (last.get(operation) === text) return;
        last.set(operation, text);
        send({ type: 'value', operation, value: v ?? null, source });
      };
      const read = async () => {
        if (reading || closed || !registered || !ops) return;
        reading = true;
        try {
          for (const op of ops.reads) {
            try {
              const r = await client.invoke(contract, op, id, {});
              value(op, r[0]?.result, 'read');
            } catch (err) { send({ type: 'error', operation: op, message: (err as Error).message }); }
          }
        } finally { reading = false; }
      };
      const status = async (force: boolean) => {
        try {
          const catalog = await rest.catalog(force);
          const impl = catalog.implementations.find((i) => implementationKey(i) === id);
          const present = !!impl && all(impl, 'serviceInterfaces').some((c) => get(c, 'name') === contract);
          if (present === registered) return;
          registered = present;
          send({ type: 'status', registered: present });
          for (const sub of subs) sub.close();
          subs = [];
          if (!present) { last.clear(); return; }
          ops = liveOperations(catalog, contract, id);
          send({ type: 'operations', ...ops });
          for (const op of ops.pushes) {
            try {
              subs.push(await client.messaging.subscribe(contract, op, id, {},
                (v) => { value(op, v, 'push'); void read(); },
                (err) => send({ type: 'error', operation: op, message: err.message })));
            } catch (err) { send({ type: 'error', operation: op, message: (err as Error).message }); }
          }
          await read();
        } catch (err) { send({ type: 'error', message: (err as Error).message }); }
      };
      await status(true);
      const readTimer = setInterval(() => void read(), Math.max(1, Number(q.poll ?? 3)) * 1000);
      const statusTimer = setInterval(() => void status(true), 10_000);
      req.on('close', () => {
        closed = true;
        clearInterval(readTimer);
        clearInterval(statusTimer);
        for (const sub of subs) sub.close();
      });
    });
    app.get('/api/catalog/xmi', async (req, res) => {
      const url = String(req.query.url ?? '');
      if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'url must be an http(s) broker URL' });
      try {
        const broker = this.broker(url, req.query.callBase ? String(req.query.callBase) : undefined);
        // ?refresh waits for a fresh catalog; else the cached one (also an old one while a reload runs)
        res.type('application/xml').send(await broker.document(Boolean(req.query.refresh)));
      } catch (err) {
        res.status(502).json({ error: (err as Error).message });
      }
    });
    // The payload models (DDSR #256) for the editor: the classes the catalog names by nsURI
    // (return types of operations). The same sources as the messaging (payload-models.ts): the local
    // Ecore files, then the broker. Never to another host.
    app.get('/api/models', (req, res) => {
      if (!fromThisHost(req)) return res.status(403).json({ error: 'payload models only for this host' });
      res.set('cache-control', 'no-store');
      res.json(localModels(this.options.modelPaths ?? modelPathsFromEnv()).map((m) => ({ nsUri: m.nsURI, file: basename(m.path) })));
    });
    app.get('/api/models/content', async (req, res) => {
      const nsUri = String(req.query.nsUri ?? '');
      if (!nsUri) return res.status(400).json({ error: 'nsUri is needed' });
      res.set('cache-control', 'no-store');
      const local = fromThisHost(req) ? localModelText(nsUri, this.options.modelPaths ?? modelPathsFromEnv()) : undefined;
      if (local !== undefined) return res.type('application/xml').send(local);
      const url = String(req.query.url ?? '');
      if (/^https?:\/\//.test(url)) {
        try {
          const r = await (brokerAccess().fetcher ?? fetch)(`${url.replace(/\/+$/, '')}/models?nsURI=${encodeURIComponent(nsUri)}`, { headers: { accept: 'application/xml' } });
          if (r.ok) return res.type('application/xml').send(await r.text());
        } catch { /* no model from the broker */ }
      }
      res.status(404).json({ error: `no payload model ${nsUri}` });
    });
    // The broker a new flow gets (DDSR_BROKER_URL, DDSR_MQTT_URL); {}: the editor's own default. Only
    // the URLs, never the login.
    app.get('/api/broker-defaults', (_req, res) => {
      res.set('cache-control', 'no-store');
      res.json(brokerAccess().defaults ?? {});
    });
    // The tag service of the broker (tags.ts). The changes are open for all hosts, as save, deploy
    // and invoke are: the editor runs on another host than the server (the server on the device).
    this.tags.routes(app);
    app.get('/api/contracts', async (req, res) => {
      const url = String(req.query.url ?? '');
      if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'url must be an http(s) broker URL' });
      try {
        const broker = this.broker(url, req.query.callBase ? String(req.query.callBase) : undefined);
        res.json(catalogModel(await broker.catalog(Boolean(req.query.refresh))));
      } catch (err) {
        res.status(502).json({ error: (err as Error).message });
      }
    });
  }
}
