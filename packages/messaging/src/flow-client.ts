// What a flow needs from one DDSR broker: calls that go over REST or messaging, whichever the
// implementation offers; observation of state that is pushed where a contract broadcasts and
// polled where not; registry events. Used by the Node-RED nodes (one per ddsr-broker).
import { Broker, all, contractNamed, get, idMatcher, sharedCatalogStore, type CatalogStore } from '@ddsr-flow/catalog';
import { brokerAccess } from './broker-access.js';
import { Messaging, type EventTransport, type RegistryEvent } from './messaging.js';

export interface FlowClientOptions {
  /** Broker REST base, or the relay URL. */
  url: string;
  /** Relay prefix for REST operation calls. */
  callBase?: string;
  /** Preferred when an implementation offers an operation over both. Default REST. */
  transport?: 'REST' | 'MESSAGING';
  events?: EventTransport;
  mqttUrl?: string;
  /** Overrides the MQTT broker that implementations announce (tests, NAT). */
  callBrokerUrl?: string;
  originLabel?: string;
  fetcher?: typeof fetch;
  log?: (message: string) => void;
  /** Payload models for stream values over REST (default: env DDSR_FLOW_MODELS); see MessagingOptions.modelPaths. */
  modelPaths?: string[];
}

export interface Observation {
  /** push: subscribed to a broadcast or stream; poll: reading every pollSeconds. */
  readonly mode: 'push' | 'poll';
  readonly operation?: string;
  close(): void;
}

export interface ObserveOptions {
  contract: string;
  implementationId: string;
  /** BROADCAST/STREAM operation; empty: the only one of the contract. */
  operation?: string;
  pollSeconds?: number;
  /** A changed value: the first one of an implementation has previous undefined. */
  onChange(implementationId: string, value: unknown, previous: unknown): void;
  onError(error: Error): void;
  /** Called whenever the mode is (re)decided. */
  onMode?(mode: 'push' | 'poll' | 'waiting', detail: string): void;
}

type Result = Array<{ implementationId: string; result: unknown }>;

export class FlowClient {
  readonly rest: Broker;
  readonly messaging: Messaging;
  /** The catalog of the broker URL, shared by rest, messaging and every other FlowClient of the URL. */
  readonly catalogStore: CatalogStore;
  private released = false;

  constructor(readonly options: FlowClientOptions) {
    this.catalogStore = sharedCatalogStore({ url: options.url, fetcher: options.fetcher ?? brokerAccess().fetcher, log: options.log });
    // the calls carry the login only to the services of DDSR_SERVICES, not as the catalog does
    this.rest = new Broker({ url: options.url, callBase: options.callBase, fetcher: options.fetcher ?? brokerAccess().serviceFetcher, store: this.catalogStore });
    this.messaging = new Messaging({
      brokerUrl: options.url, events: options.events ?? 'none', mqttUrl: options.mqttUrl,
      callBrokerUrl: options.callBrokerUrl, originLabel: options.originLabel, fetcher: options.fetcher, log: options.log,
      callBase: options.callBase, modelPaths: options.modelPaths, catalogStore: this.catalogStore,
    });
    // The event stream is open from the start: each registry event (and RESYNC) starts a reload of
    // the shared catalog in the background (Messaging); while it is open the catalog has no TTL.
    if ((options.events ?? 'none') !== 'none') this.messaging.watch(() => undefined);
  }

  /** Calls contract.operation on every matching implementation, each over what it offers. */
  /** Parameter names of an operation, in order (from the catalog). */
  async parameters(contract: string, operation: string): Promise<string[]> {
    const c = contractNamed(await this.rest.catalog(), contract);
    const op = all(c, 'operations').find((o) => get(o, 'name') === operation);
    if (!op) throw new Error(`contract ${contract} has no operation ${operation}`);
    return all(op, 'parameters').map((p) => get(p, 'name') as string);
  }

  /**
   * The arguments of an operation from one value (an input of a DDSR instance): no parameter,
   * nothing; one parameter, the value itself; several, the value is an object by parameter name.
   */
  async argumentsOf(contract: string, operation: string, value: unknown): Promise<Record<string, unknown>> {
    const names = await this.parameters(contract, operation);
    if (!names.length) return {};
    if (names.length === 1) return { [names[0]]: value };
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${operation} takes ${names.join(', ')}: msg.payload must be an object with these names`);
    }
    const v = value as Record<string, unknown>;
    return Object.fromEntries(names.filter((n) => n in v).map((n) => [n, v[n]]));
  }

  async invoke(contract: string, operation: string, implementationId: string, args: Record<string, unknown>, multiple = false): Promise<Result> {
    const impls = await this.messaging.implementations(contract, implementationId);
    if (!impls.length) throw new Error(`no implementation of ${contract} matches "${implementationId}"`);
    if (!multiple && impls.length > 1) {
      throw new Error(`"${implementationId}" matches ${impls.length} implementations of ${contract}; set multiple to call all`);
    }
    const out: Result = [];
    for (const impl of impls) {
      const offer = this.messaging.offers(impl, contract, operation);
      const id = impl.implementationId;
      const results = offer.messaging && (!offer.rest || this.options.transport === 'MESSAGING')
        ? await this.messaging.invoke(contract, operation, id, args).catch(declaredAsName)
        // REST, also for an operation the implementation does not offer: Broker says why not.
        : await this.rest.invoke(contract, operation, id, args);
      // one shape on every path: enum attributes as their literal, as the stream values have them
      for (const r of results) out.push({ ...r, result: await this.messaging.plainResult(impl, contract, operation, r.result) });
    }
    return out;
  }

  /** Listens to registry events (needs events); returns the unsubscribe. */
  watch(listener: (event: RegistryEvent) => void): () => void {
    return this.messaging.watch(listener);
  }

  /**
   * Observes the matching implementations: pushed when every one offers the broadcast/stream
   * operation over messaging, polled otherwise. Re-decided on registry events of the contract.
   */
  observe(o: ObserveOptions): Observation {
    const last = new Map<string, string>();
    let closed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let subscription: { close(): void } | undefined;
    let mode: 'push' | 'poll' = 'poll';
    let operation: string | undefined;
    let polling = false;
    let waiting = false;
    let generation = 0;

    const changed = (id: string, value: unknown) => {
      const text = JSON.stringify(value ?? null);
      const before = last.get(id);
      if (before === text) return;
      last.set(id, text);
      o.onChange(id, value, before === undefined ? undefined : JSON.parse(before));
    };
    const poll = async () => {
      if (polling || closed) return;
      polling = true;
      try {
        const states = await this.rest.state(o.contract, o.implementationId);
        if (!states.length) {
          // Not an error: the implementation may register later (a registry event restarts).
          if (!waiting) o.onMode?.('waiting', `no ${o.implementationId}`);
          waiting = true;
          return;
        }
        if (waiting) o.onMode?.('poll', `every ${Math.max(o.pollSeconds ?? 5, 1)} s`);
        waiting = false;
        for (const s of states) changed(s.implementationId, await this.plainState(o.contract, s.implementationId, s.state));
      } catch (err) {
        o.onError(err as Error);
      } finally {
        polling = false;
      }
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
      subscription?.close();
      subscription = undefined;
    };
    const start = async () => {
      const mine = ++generation;
      stop();
      try {
        const decided = await this.pushOperation(o.contract, o.implementationId, o.operation);
        if (closed || mine !== generation) return;
        if (decided) {
          const sub = await this.messaging.subscribe(o.contract, decided, o.implementationId, {},
            (value, id) => changed(id, value), (err) => o.onError(err));
          if (closed || mine !== generation) { sub.close(); return; }
          subscription = sub;
          mode = 'push';
          operation = decided;
          o.onMode?.('push', `${decided} of ${sub.implementationIds.length}`);
          return;
        }
      } catch (err) {
        o.onError(err as Error);
      }
      if (closed || mine !== generation) return;
      mode = 'poll';
      operation = undefined;
      waiting = false;
      const seconds = Math.max(o.pollSeconds ?? 5, 1);
      timer = setInterval(poll, seconds * 1000);
      o.onMode?.('poll', `every ${seconds} s`);
      void poll();
    };

    const matches = idMatcher(o.implementationId);
    const unwatch = (this.options.events ?? 'none') === 'none' ? undefined : this.watch((e) => {
      if (e.type === 'RESYNC' || (e.contracts.includes(o.contract) && e.implementationIds.some(matches))) {
        if (e.type === 'UNREGISTERING' || e.type === 'RETIRED') for (const id of e.implementationIds) last.delete(id);
        void start();
      }
    });
    void start();
    return {
      get mode() { return mode; },
      get operation() { return operation; },
      close: () => {
        closed = true;
        unwatch?.();
        stop();
      },
    };
  }

  async close(): Promise<void> {
    await this.messaging.close();
    if (!this.released) {
      this.released = true;
      this.catalogStore.release();
    }
  }

  /**
   * A polled state (Broker.state: the merged answers of the REST readings) in the one shape of a
   * flow: along the return type of every reading (VALUE over REST, no required parameter).
   */
  private async plainState(contract: string, implementationId: string, state: unknown): Promise<unknown> {
    if (!state || typeof state !== 'object') return state;
    const [impl] = await this.messaging.implementations(contract, implementationId);
    if (!impl) return state;
    let out: unknown = state;
    for (const operation of await this.parametersFree(contract)) {
      const offer = this.messaging.offers(impl, contract, operation);
      if (offer.rest && (offer.delivery === 'VALUE' || offer.delivery === 'PROMISE')) out = await this.messaging.plainResult(impl, contract, operation, out);
    }
    return out;
  }

  /** Operations of a contract without parameters (from the catalog). */
  private async parametersFree(contract: string): Promise<string[]> {
    const c = contractNamed(await this.rest.catalog(), contract);
    return all(c, 'operations').filter((o) => !all(o, 'parameters').length).map((o) => get(o, 'name') as string);
  }

  /** The operation to subscribe to, or undefined when the observation has to poll. */
  private async pushOperation(contract: string, implementationId: string, wanted?: string): Promise<string | undefined> {
    const candidates = wanted ? [wanted] : await this.messaging.streamOperations(contract);
    if (candidates.length !== 1) {
      if (wanted === undefined && candidates.length > 1) throw new Error(`${contract} has ${candidates.length} stream operations (${candidates.join(', ')}); name one`);
      return undefined;
    }
    const impls = await this.messaging.implementations(contract, implementationId);
    if (!impls.length) return undefined;
    const ok = impls.every((i) => {
      const offer = this.messaging.offers(i, contract, candidates[0]);
      return offer.messaging && ['BROADCAST', 'STREAM'].includes(offer.delivery) && !offer.required.length;
    });
    if (!ok && wanted) throw new Error(`${contract}.${wanted} is not a stream without arguments offered over messaging by every match of "${implementationId}"`);
    return ok ? candidates[0] : undefined;
  }
}

/**
 * A declared exception over messaging (DdsrServiceError with the ServiceException) as over REST
 * (CallError): err.exception is the exception's name, so one error boundary event fits both.
 */
function declaredAsName(err: unknown): never {
  const e = err as Error & { exception?: { name?: string; type?: string } };
  if (e?.name === 'DdsrServiceError' && e.exception && typeof e.exception === 'object') {
    const out = new Error(e.message) as Error & { exception?: string; exceptionType?: string };
    out.exception = e.exception.name;
    out.exceptionType = e.exception.type;
    throw out;
  }
  throw err;
}
