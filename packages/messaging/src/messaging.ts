// DDSR messaging for flows: the typed catalog of one broker, calls over a MessagingFlavor,
// BROADCAST/STREAM return values as subscriptions, and registry events over SSE or MQTT.
// The wire is the DDSR TS client's (@ddsr/client, @ddsr/transport-mqtt); this module only
// finds the implementation, operation and flavor a flow names.
import { DDSRPackage } from '@ddsr/model';
import { EPackageRegistry, type EObject } from '@emfts/core';
import {
  RestEventSource, decodeResult, declaredByCode, deserializeFromXmi, toArray, type DdsrEventSource, type EventSubscription,
} from '@ddsr/client';
import type {
  MessagingFlavor, RemoteServiceRegistry, ServiceEvent, ServiceFlavor, ServiceImplementation, ServiceInterface,
  ServiceOperation, ServiceOperationFlavor,
} from '@ddsr/model';
import { MqttEventSource, MqttFlavorPlugin } from '@ddsr/transport-mqtt';
import {
  CatalogStore, buildRequest, idMatcher, operationCallsVia, quietUnresolved, sharedCatalogStore, type Catalog,
} from '@ddsr-flow/catalog';
import { brokerAccess, mqttsUrl } from './broker-access.js';
import { PayloadModels } from './payload-models.js';
import { classifierAt, toPlain, typeNamespaces, withLiterals, xmiToPlain } from './plain-values.js';
import { RestStream, readEvent, type Decoded } from './rest-stream.js';

export type EventTransport = 'sse' | 'mqtt' | 'none';

export interface MessagingOptions {
  /** DDSR broker REST base, e.g. http://localhost:18887/ddsr/rest */
  brokerUrl: string;
  /** Where registry events come from (default sse). */
  events?: EventTransport;
  /** MQTT broker of the registry events (events = mqtt), e.g. mqtt://localhost:18830 */
  mqttUrl?: string;
  /** Overrides the MQTT broker a MessagingFlavor announces (e.g. a container name seen from the host). */
  callBrokerUrl?: string;
  /** Relay prefix for REST operation calls (streams over SSE), as Broker.callBase. */
  callBase?: string;
  /**
   * Payload models: Ecore files or directories (default: env DDSR_FLOW_MODELS). Also asked: the
   * broker (GET /models). Unknown models: values are read without the model (xmiToPlain).
   */
  modelPaths?: string[];
  /** BROADCAST over REST: values held for a slow receiver (default 64), reconnect backoff. */
  restStream?: { bufferSize?: number; idleMs?: number; reconnect?: { initialMs?: number; maxMs?: number; maxAttempts?: number } };
  /** Which system this is, on every call (CloudEvents source) and on the reply topics. */
  originLabel?: string;
  /** Reply wait for calls, in ms (default 10 s). */
  timeoutMs?: number;
  /** Without registry events: after this time (ms) a read starts a background reload (default 30 s). */
  catalogTtlMs?: number;
  /**
   * The catalog cache. Default: the shared store of brokerUrl (sharedCatalogStore), released on
   * close. A given store is not released here. 'private': an own store, not shared (a caller that
   * changes the registry it gets).
   */
  catalogStore?: CatalogStore | 'private';
  /**
   * Default: the global fetch; for the broker itself (catalog, models, events) with the login of this
   * process (broker-access.ts). A call of a service never carries that login.
   */
  fetcher?: typeof fetch;
  log?: (message: string) => void;
}

/** A registry change as a flow sees it. */
export interface RegistryEvent {
  /** REGISTERED, MODIFIED, MODIFIED_ENDMATCH, UNREGISTERING, RETIRED, UPGRADE_AVAILABLE; RESYNC after a (re)connect. */
  type: string;
  /** The implementation, when the event names exactly one. */
  implementationId?: string;
  implementationIds: string[];
  contracts: string[];
  reason?: string;
  timestamp?: string;
  /** The service reference the event is about. */
  referenceId?: string;
}

/** What an implementation announces for one operation. */
export interface Offer {
  rest: boolean;
  messaging: boolean;
  /** VALUE, PROMISE, STREAM or BROADCAST */
  delivery: string;
  /** Names of the parameters that are not optional. */
  required: string[];
}

interface Resolved {
  implementation: ServiceImplementation;
  operation: ServiceOperation;
  flavor: ServiceFlavor;
  operationFlavor: ServiceOperationFlavor;
}

const className = (o: unknown) => (o as EObject | undefined)?.eClass?.().getName();

export class Messaging {
  /** The catalog cache (shared per broker URL unless the options say otherwise). */
  readonly catalogStore: CatalogStore;
  private ownsStore: boolean;
  private releaseEvents?: () => void;
  private readonly fetcher: typeof fetch;
  private readonly log: (message: string) => void;
  private plugin?: MqttFlavorPlugin;
  private source?: EventSubscription;
  private readonly listeners = new Set<(event: RegistryEvent) => void>();
  readonly models: PayloadModels;

  constructor(readonly options: MessagingOptions) {
    const fetcher = options.fetcher ?? brokerAccess().fetcher;
    this.fetcher = fetcher ?? ((...a) => fetch(...a));
    this.log = options.log ?? (() => undefined);
    const given = options.catalogStore;
    this.ownsStore = !(given instanceof CatalogStore);
    this.catalogStore = given instanceof CatalogStore ? given
      : given === 'private'
        ? new CatalogStore({ url: options.brokerUrl, fetcher, ttlMs: options.catalogTtlMs, log: this.log }).acquire()
        : sharedCatalogStore({ url: options.brokerUrl, fetcher, ttlMs: options.catalogTtlMs, log: this.log });
    this.models = new PayloadModels({
      paths: options.modelPaths,
      log: this.log,
      fetchModel: async (nsURI) => {
        const url = `${options.brokerUrl.replace(/\/+$/, '')}/models?nsURI=${encodeURIComponent(nsURI)}`;
        const response = await this.fetcher(url, { headers: { accept: 'application/xml' } });
        return response.ok ? await response.text() : undefined;
      },
    });
  }

  /**
   * The broker's registry, typed. From the catalog store: the cached one, also an old one while a
   * reload runs; force waits for a fresh load. A registry event starts a reload in the background.
   */
  async registry(force = false): Promise<RemoteServiceRegistry> {
    const { document, catalog } = await this.catalogStore.get(force, this.options.catalogTtlMs);
    return typedRegistry(catalog, document, this.options.brokerUrl);
  }

  /** The catalog changed: a reload in the background (the old registry stays until it is ready). */
  invalidate(): void {
    void this.catalogStore.refresh();
  }

  /** Implementations of the contract whose id matches the selector (glob, comma separated). */
  async implementations(contract: string, implementationId: string | undefined): Promise<ServiceImplementation[]> {
    const registry = await this.registry();
    const matches = idMatcher(implementationId);
    const own = toArray<ServiceImplementation>(registry.implementations);
    const all = own.length ? own : toArray<{ implementations: unknown }>(registry.providers)
      .flatMap((p) => toArray<ServiceImplementation>(p.implementations));
    return all.filter((i) => matches(i.implementationId)
      && toArray<ServiceInterface>(i.serviceInterfaces).some((c) => c.name === contract));
  }

  /** How contract.operation can be called on this implementation: over REST, over messaging, both or neither. */
  offers(implementation: ServiceImplementation, contract: string, operation: string): Offer {
    const c = toArray<ServiceInterface>(implementation.serviceInterfaces).find((x) => x.name === contract);
    const op = c && toArray<ServiceOperation>(c.operations).find((o) => o.name === operation);
    const kinds = new Set<string>();
    if (op) {
      for (const flavor of toArray<ServiceFlavor>(implementation.flavors)) {
        if (findOperationFlavor(flavor, op)) kinds.add(className(flavor) === 'MessagingFlavor' ? 'messaging' : 'rest');
      }
    }
    return {
      rest: kinds.has('rest'), messaging: kinds.has('messaging'),
      delivery: String(op?.returnValue?.delivery ?? 'VALUE'),
      required: op ? toArray<{ name: string; optional?: boolean }>(op.parameters).filter((p) => !p.optional).map((p) => p.name) : [],
    };
  }

  /** Operations of the contract whose return value is a BROADCAST or STREAM. */
  async streamOperations(contract: string): Promise<string[]> {
    const registry = await this.registry();
    const c = toArray<ServiceInterface>(registry.catalog).find((x) => x.name === contract);
    return c ? toArray<ServiceOperation>(c.operations)
      .filter((o) => ['BROADCAST', 'STREAM'].includes(String(o.returnValue?.delivery ?? ''))).map((o) => o.name) : [];
  }

  /**
   * A result of contract.operation in the one shape of a flow (plain-values.ts): a model object
   * as plain JSON (toPlain); a JSON answer (a REST call) along the return type of the operation,
   * enum attributes as their literal (withLiterals). The return type comes from the catalog and
   * the payload models (local files, the broker); when it stays unknown, the value stays as it came.
   */
  async plainResult(implementation: ServiceImplementation, contract: string, operation: string, value: unknown): Promise<unknown> {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    const c = toArray<ServiceInterface>(implementation.serviceInterfaces).find((x) => x.name === contract);
    const op = c && toArray<ServiceOperation>(c.operations).find((o) => o.name === operation);
    return withLiterals(value, op ? await this.returnType(op) : undefined);
  }

  /** The classifier of an operation's return value, or undefined when its model is unknown. */
  private async returnType(op: ServiceOperation): Promise<unknown> {
    const type = op.returnValue?.eType as unknown as { eIsProxy?(): boolean; eProxyURI?(): unknown; eClass?(): unknown } | undefined;
    if (!type) return undefined;
    if (!type.eIsProxy?.()) return type;
    const uri = String(type.eProxyURI?.() ?? '');
    const ns = uri.split('#')[0];
    if (!ns) return undefined;
    if ((await this.models.ensure([ns])).length) return undefined;
    return classifierAt(uri, EPackageRegistry.INSTANCE);
  }

  /** Calls contract.operation over messaging on every matching implementation. */
  async invoke(contract: string, operation: string, implementationId: string, args: Record<string, unknown>, multiple = false):
    Promise<Array<{ implementationId: string; result: unknown }>> {
    const targets = await this.targets(contract, operation, implementationId, multiple);
    const out = [];
    for (const t of targets) {
      if (t.operation.returnValue?.delivery && String(t.operation.returnValue.delivery) !== 'VALUE'
        && String(t.operation.returnValue.delivery) !== 'PROMISE') {
        throw new Error(`${contract}.${operation} returns a ${t.operation.returnValue.delivery}; subscribe to it instead`);
      }
      out.push({ implementationId: t.implementation.implementationId, result: await this.call(t, args) });
    }
    return out;
  }

  /**
   * Receives the values of a BROADCAST or STREAM return value, of every matching implementation.
   * Ends when close() is called; onError gets a failed stream (it is not restarted here), onEnd a
   * stream that the provider ended. Backpressure: when onValue returns a promise, the next value is
   * taken only after it resolves; the DDSR session grants new credit only for taken values, so a
   * slow receiver slows the provider (WIRE_FORMAT.md, "A stream as the answer").
   * An implementation without a MessagingFlavor for the operation but with a RestFlavor: the
   * values come as Server-Sent Events (RestStream; a BROADCAST reconnects, never holds the
   * source); each value is plain JSON with the model's feature names, plus `online` from the
   * CloudEvent extension of the same name when the value is an object.
   */
  async subscribe(
    contract: string, operation: string, implementationId: string, args: Record<string, unknown>,
    onValue: (value: unknown, implementationId: string) => void | Promise<void>, onError: (error: Error, implementationId: string) => void,
    onEnd?: (implementationId: string) => void,
  ): Promise<{ implementationIds: string[]; close(): void }> {
    const targets = await this.targets(contract, operation, implementationId, true, true);
    const iterators: AsyncIterator<unknown>[] = [];
    let closed = false;
    const close = () => {
      closed = true;
      for (const it of iterators) void it.return?.();
    };
    try {
      for (const t of targets) {
        const delivery = String(t.operation.returnValue?.delivery ?? 'VALUE');
        if (delivery !== 'BROADCAST' && delivery !== 'STREAM') {
          throw new Error(`${contract}.${operation} returns a ${delivery}, not a stream; call it instead`);
        }
        const messaging = className(t.flavor) === 'MessagingFlavor';
        // Over messaging the client reads each value as a model object as it arrives: its payload
        // model must be known before the first one (local files or GET /models of the broker), else
        // the object cannot be created and the value is lost. The REST stream loads it per event.
        if (messaging) await this.returnType(t.operation);
        const values = messaging
          ? (await this.call(t, args)) as AsyncIterable<unknown>
          : this.restStream(contract, t, args, delivery);
        const it = values[Symbol.asyncIterator]();
        iterators.push(it);
        const id = t.implementation.implementationId;
        // the values of a REST stream are plain already (decodeEvent); those over messaging are model objects
        const take = messaging
          ? async (v: unknown) => onValue(await this.plainResult(t.implementation, contract, operation, v), id)
          : (v: unknown) => onValue(v, id);
        // after close() neither an end nor an error is reported (a closed iterator may still answer done)
        void drain(it, take, (err) => { if (!closed) onError(err, id); }, () => { if (!closed) onEnd?.(id); });
      }
    } catch (err) {
      close(); // the streams opened before the failure
      throw err;
    }
    return {
      implementationIds: targets.map((t) => t.implementation.implementationId),
      close,
    };
  }

  /** Listens to registry events; the first listener opens the event stream. Returns the unsubscribe. */
  watch(listener: (event: RegistryEvent) => void): () => void {
    this.listeners.add(listener);
    if (!this.source) this.openEvents();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && this.source) {
        const s = this.source;
        this.source = undefined;
        this.releaseEvents?.();
        this.releaseEvents = undefined;
        void s.close();
      }
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    await this.source?.close().catch(() => undefined);
    this.source = undefined;
    this.releaseEvents?.();
    this.releaseEvents = undefined;
    if (this.ownsStore) {
      this.ownsStore = false;
      this.catalogStore.release();
    }
    await this.plugin?.close();
    this.plugin = undefined;
  }

  private async targets(contract: string, operation: string, implementationId: string, multiple: boolean, rest = false): Promise<Resolved[]> {
    const impls = await this.implementations(contract, implementationId);
    if (!impls.length) throw new Error(`no implementation of ${contract} matches "${implementationId}"`);
    if (!multiple && impls.length > 1) {
      throw new Error(`"${implementationId}" matches ${impls.length} implementations of ${contract}; set multiple to call all`);
    }
    return impls.map((impl) => {
      const found = this.resolveIn(impl, contract, operation) ?? (rest ? this.resolveIn(impl, contract, operation, 'RestFlavor') : undefined);
      if (!found) throw new Error(`implementation ${impl.implementationId} has no ${rest ? 'messaging or REST' : 'messaging'} flavor for ${contract}.${operation}`);
      return found;
    });
  }

  private resolveIn(implementation: ServiceImplementation, contract: string, operation: string, kind = 'MessagingFlavor'): Resolved | undefined {
    const c = toArray<ServiceInterface>(implementation.serviceInterfaces).find((x) => x.name === contract);
    const op = c && toArray<ServiceOperation>(c.operations).find((o) => o.name === operation);
    if (!op) return undefined;
    for (const flavor of toArray<ServiceFlavor>(implementation.flavors)) {
      if (className(flavor) !== kind) continue;
      const opFlavor = findOperationFlavor(flavor, op);
      if (opFlavor) return { implementation, operation: op, flavor, operationFlavor: opFlavor };
    }
    return undefined;
  }

  /** The values of a stream over REST (SSE). */
  private restStream(contract: string, t: Resolved, args: Record<string, unknown>, delivery: string): RestStream {
    const operation = t.operation.name;
    const impl = t.implementation.implementationId;
    const calls = operationCallsVia(t.implementation as unknown as EObject, this.options.callBase);
    const restCall = calls.find((c) => c.operation === operation && c.contract === contract) ?? calls.find((c) => c.operation === operation);
    if (!restCall) throw new Error(`implementation ${impl} has no REST flavor for ${contract}.${operation}`);
    const { url, init } = buildRequest(restCall, args);
    const label = `${contract}.${operation} of ${impl}`;
    const settings = this.options.restStream ?? {};
    return new RestStream({
      label, url, fetcher: this.options.fetcher ?? brokerAccess().serviceFetcher, log: this.log, // a service call
      init: { ...init, headers: { ...(init.headers as Record<string, string>), accept: 'text/event-stream' } },
      delivery: delivery === 'STREAM' ? 'STREAM' : 'BROADCAST',
      overflow: String(t.operation.returnValue?.overflow ?? 'DISCARD_OLDEST'),
      bufferSize: settings.bufferSize, idleMs: settings.idleMs, reconnect: settings.reconnect,
      decode: (data) => this.decodeEvent(data),
      failure: (message, code) => {
        const declared = code ? declaredByCode(t.operation, code) : undefined;
        const error = new Error(`${label}: ${message}: ${declared ? `declared:${code}` : 'failed'}`) as Error & { exception?: string };
        if (declared) error.exception = declared.name ?? undefined;
        return error;
      },
    });
  }

  /**
   * One SSE event of a stream: the CloudEvent's ServiceInvocationResult as plain JSON, read with
   * the payload model when it is known (or can be loaded), else without it; `online` from the
   * CloudEvent added to an object value.
   */
  async decodeEvent(data: string): Promise<Decoded> {
    const { document, online } = readEvent(data);
    const unknown = await this.models.ensure(typeNamespaces(document));
    let decoded: Decoded;
    if (!unknown.length) {
      const r = decodeResult(document);
      decoded = r.error !== undefined ? { error: r.error, code: r.code ?? 0 } : { value: toPlain(r.value) };
    } else {
      const r = xmiToPlain(document);
      decoded = r.error !== undefined ? { error: r.error, code: r.code ?? 0 } : { value: r.value };
    }
    if ('value' in decoded && online !== undefined) {
      decoded.online = online;
      const v = decoded.value;
      if (v && typeof v === 'object' && !Array.isArray(v)) decoded.value = { ...(v as Record<string, unknown>), online };
    }
    return decoded;
  }

  private call(t: Resolved, args: Record<string, unknown>): Promise<unknown> {
    if (className(t.flavor) !== 'MessagingFlavor') {
      return Promise.reject(new Error(`${t.implementation.implementationId}: ${t.operation.name} is not offered over messaging`));
    }
    const kind = String((t.flavor as MessagingFlavor).kind ?? 'MQTT');
    if (kind !== 'MQTT') return Promise.reject(new Error(`messaging kind ${kind} is not supported yet (MQTT only)`));
    this.plugin ??= new MqttFlavorPlugin({
      brokerUrl: this.options.callBrokerUrl,
      originLabel: this.options.originLabel ?? 'ddsr-flow',
      timeoutMs: this.options.timeoutMs,
      consumer: brokerAccess().consumer,
      clientFactory: brokerAccess().clientFactory,
      log: this.log,
    });
    return this.plugin.invoke(t.operation, args, t.flavor, t.operationFlavor);
  }

  private openEvents(): void {
    const transport = this.options.events ?? 'sse';
    if (transport === 'none') return;
    const source: DdsrEventSource = transport === 'mqtt'
      ? new MqttEventSource({ brokerUrl: mqttsUrl(required(this.options.mqttUrl, 'mqttUrl')), tls: brokerAccess().tlsFor(this.options.mqttUrl ?? ''), clientId: `ddsr-flow-${process.pid}-${Date.now()}`, log: this.log })
      : new RestEventSource({ brokerUrl: this.options.brokerUrl, flavors: '', originLabel: this.options.originLabel ?? 'ddsr-flow', fetchFn: this.fetcher, log: this.log });
    // The broker over-delivers on purpose (e.g. an UNREGISTERING on the interface topic and on
    // _unknown); a flow fires once per transition.
    const recent: string[] = [];
    const emit = (event: RegistryEvent) => {
      if (event.type !== 'RESYNC') {
        const key = `${event.type}|${event.referenceId ?? event.implementationIds.join(',')}|${event.timestamp ?? ''}`;
        if (recent.includes(key)) return;
        recent.push(key);
        if (recent.length > 64) recent.shift();
      }
      // RESYNC too: events can be lost while the stream was down. The listeners get the event when
      // the reload is done (also when it failed), so a read in a listener sees the new catalog.
      // Other readers do not wait: they get the old catalog until then.
      void this.catalogStore.refresh().then(() => {
        for (const l of this.listeners) {
          try { l(event); } catch (err) { this.log(`registry listener: ${String(err)}`); }
        }
      });
    };
    this.releaseEvents?.();
    this.releaseEvents = this.catalogStore.holdEvents();
    this.source = source.open({
      onEvent: (e) => emit(toRegistryEvent(e)),
      onStreamEstablished: () => emit({ type: 'RESYNC', implementationIds: [], contracts: [] }),
    });
  }
}

// The typed registry of a catalog. readCatalog reads with the generated DDSR package when it is
// registered (@ddsr/client registers it on import), so the registry of the catalog is typed already
// and the document is parsed once. Else (another package was registered first) one more parse,
// kept per catalog.
const typedRegistries = new WeakMap<Catalog, RemoteServiceRegistry>();

function typedRegistry(catalog: Catalog, document: string, brokerUrl: string): RemoteServiceRegistry {
  const known = typedRegistries.get(catalog);
  if (known) return known;
  let registry: RemoteServiceRegistry | undefined;
  if (className(catalog.registry) === 'RemoteServiceRegistry' && catalog.registry.eClass().getEPackage() === DDSRPackage.eINSTANCE) {
    registry = catalog.registry as unknown as RemoteServiceRegistry;
  } else {
    const url = `${brokerUrl.replace(/\/+$/, '')}/catalog/`;
    const read = quietUnresolved(url, () => deserializeFromXmi(document, 'services:registry'));
    const roots = (Array.isArray(read) ? read : [read]) as EObject[];
    registry = roots.find((r) => className(r) === 'RemoteServiceRegistry') as unknown as RemoteServiceRegistry | undefined;
    if (!registry) throw new Error(`${url} holds no RemoteServiceRegistry`);
  }
  typedRegistries.set(catalog, registry);
  return registry;
}

function findOperationFlavor(flavor: ServiceFlavor, op: ServiceOperation): ServiceOperationFlavor | undefined {
  return toArray<ServiceOperationFlavor>(flavor.operationFlavors)
    .find((f) => f.operation === op || (f.operation?.name ?? f.name) === op.name);
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function toRegistryEvent(e: ServiceEvent): RegistryEvent {
  // The event document carries copies of the reference, its provider and its implementations.
  const fromRegistration = e.reference?.registration?.implementation;
  const ofProvider = toArray<ServiceImplementation>(e.reference?.provider?.implementations);
  const impls = fromRegistration ? [fromRegistration] : ofProvider;
  return {
    type: String(e.type),
    implementationId: impls.length === 1 ? impls[0].implementationId : undefined,
    implementationIds: impls.map((i) => i.implementationId),
    contracts: [...new Set(impls.flatMap((i) => toArray<ServiceInterface>(i.serviceInterfaces).map((c) => c.name)))],
    reason: e.reasonCode,
    timestamp: e.timestamp ? new Date(e.timestamp).toISOString() : undefined,
    referenceId: e.reference?.id,
  };
}

/**
 * Takes the values of a stream one by one: the next only after onValue (and its promise) is done.
 * onEnd: the stream ended on its own; onError: it failed. A closed iterator ends without a call.
 */
export async function drain(
  it: AsyncIterator<unknown>, onValue: (value: unknown) => void | Promise<void>, onError: (error: Error) => void, onEnd?: () => void,
): Promise<void> {
  try {
    for (let next = await it.next(); !next.done; next = await it.next()) await onValue(next.value);
    onEnd?.();
  } catch (err) {
    onError(err as Error);
  }
}
