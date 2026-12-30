// A flow as a DDSR provider: it implements a contract (from the catalog, or its own one that it
// enters into the catalog first), serves it over MQTT and registers at the broker; stop()
// withdraws first and stops serving after (consumers are told while the topics still answer).
// Calls are handed to the flow (handle) and answered by it (the returned promise); BROADCAST
// operations are fed by the flow (emit). The wire is the DDSR client's.
import '@ddsr/model';
import type { EObject } from '@emfts/core';
import { DdsrClientImpl, deserializeFromXmi, toArray, type Registration } from '@ddsr/client';
import {
  DDSRFactory, type MessagingFlavor, type ServiceImplementation, type ServiceInterface, type ServiceOperation,
  type ServiceProvider,
} from '@ddsr/model';
import { MqttOperationServer, type OperationHandlers } from '@ddsr/transport-mqtt';
import { brokerAccess } from './broker-access.js';
import { Messaging } from './messaging.js';

export interface FlowProviderOptions {
  /** DDSR broker REST base. */
  brokerUrl: string;
  /** MQTT broker the contract is served on (announced to consumers). */
  mqttUrl: string;
  /** Name of a contract in the catalog; ignored when ownContract is given. */
  contract?: string;
  /** XMI of a services:ServiceInterface the flow brings along and enters into the catalog. */
  ownContract?: string;
  implementationId: string;
  /** key=value properties of the implementation. */
  properties?: string[];
  /** Topic prefix; default ddsr/rpc/flow/<implementationId>. */
  channel?: string;
  originLabel?: string;
  log?: (message: string) => void;
}

/** A call of the flow's contract: named arguments in, the answer out (or a thrown error). */
export type CallHandler = (args: Record<string, unknown>, operation: string) => Promise<unknown>;

/** Raised by the flow to answer with a declared exception of the operation. */
export class DeclaredError extends Error {
  constructor(exception: string, message?: string) {
    super(message || exception);
    // The client matches a declared exception by the simple name of its type.
    this.name = exception.slice(exception.lastIndexOf('.') + 1);
  }
}

export class FlowProvider {
  private readonly handlers = new Map<string, CallHandler>();
  private readonly broadcasts = new Map<string, { queue: unknown[]; wake?: () => void }>();
  private server?: MqttOperationServer;
  private client?: DdsrClientImpl;
  private registration?: Registration;
  private stopped = false;
  private contractObject?: ServiceInterface;

  constructor(readonly options: FlowProviderOptions) {}

  /** The flow handles calls of this operation (one handler per operation). */
  handle(operation: string, handler: CallHandler): void {
    if (this.handlers.has(operation)) throw new Error(`operation ${operation} is handled twice`);
    this.handlers.set(operation, handler);
  }

  /** The next value of a BROADCAST operation. */
  emit(operation: string, value: unknown): void {
    const b = this.broadcasts.get(operation);
    if (!b) throw new Error(`${operation} is not a BROADCAST operation of ${this.contractName}`);
    b.queue.push(value);
    b.wake?.();
  }

  get contractName(): string {
    return this.contractObject?.name ?? this.options.contract ?? '?';
  }

  get operations(): string[] {
    return this.contractObject ? toArray<ServiceOperation>(this.contractObject.operations).map((o) => o.name) : [];
  }

  /** Serves and registers. Operations without a handler answer with an error. */
  async start(): Promise<void> {
    const log = this.options.log ?? (() => undefined);
    const contract = await this.resolveContract();
    this.contractObject = contract;
    const f = DDSRFactory.eINSTANCE;
    const id = this.options.implementationId;

    const provider = f.createServiceProvider();
    provider.name = `ddsr-flow:${id}`;
    const implementation = f.createServiceImplementation();
    implementation.name = `ddsr-flow:${id}`;
    implementation.implementationId = id;
    implementation.serviceInterfaces.push(contract);
    const flavor = f.createMessagingFlavor();
    flavor.name = `${id}-mqtt`;
    flavor.kind = 'MQTT';
    flavor.brokers.push(this.options.mqttUrl);
    flavor.channel = this.options.channel || `ddsr/rpc/flow/${id.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
    for (const op of toArray<ServiceOperation>(contract.operations)) {
      const of = f.createMessagingOperationFlavor();
      of.name = op.name;
      of.operation = op;
      flavor.operationFlavors.push(of);
    }
    implementation.flavors.push(flavor);
    for (const p of this.options.properties ?? []) {
      const at = p.indexOf('=');
      if (at <= 0) continue;
      const prop = f.createStringProperty();
      prop.name = p.slice(0, at).trim();
      prop.value = p.slice(at + 1).trim();
      implementation.properties.push(prop);
    }
    provider.implementations.push(implementation);

    const handlers: OperationHandlers = {};
    for (const op of toArray<ServiceOperation>(contract.operations)) {
      const name = op.name;
      if (String(op.returnValue?.delivery ?? '') === 'BROADCAST') {
        const b: { queue: unknown[]; wake?: () => void } = { queue: [] };
        this.broadcasts.set(name, b);
        const self = this;
        handlers[name] = (async function* () {
          while (!self.stopped) {
            while (b.queue.length) yield b.queue.shift();
            await new Promise<void>((resolve) => { b.wake = resolve; });
            b.wake = undefined;
          }
        }) as never;
        continue;
      }
      handlers[name] = async (args: Record<string, unknown>) => {
        const handler = this.handlers.get(name);
        if (!handler) throw new Error(`the flow does not handle ${contract.name}.${name}`);
        return handler(args ?? {}, name);
      };
    }

    this.server = new MqttOperationServer(flavor, handlers, {
      clientId: `ddsr-flow-${id.replace(/[^A-Za-z0-9]+/g, '-')}-${process.pid}`,
      originLabel: this.options.originLabel ?? 'ddsr-flow',
      clientFactory: brokerAccess().clientFactory,
      log: (m) => log(`mqtt: ${m}`),
    });
    await this.server.start();
    this.client = DdsrClientImpl.create({
      brokerUrl: this.options.brokerUrl,
      requestor: `ddsr-flow:${id}`,
      originLabel: this.options.originLabel ?? 'ddsr-flow',
      sessionIntervalSeconds: 0,
      fetchFn: brokerAccess().fetcher,
    });
    try {
      if (this.options.ownContract) await this.client.catalog.ensureEntry(contract);
      this.registration = await this.client.provider.publish(provider, implementation);
    } catch (err) {
      await this.server.stop().catch(() => undefined);
      await this.client.close().catch(() => undefined);
      throw err;
    }
    log(`published ${id} (${contract.name}) as ${this.registration.reference.id} on ${flavor.channel}`);
  }

  /** Withdraws first, then stops serving. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.registration?.withdraw().catch((err) => this.options.log?.(`withdraw: ${String(err)}`));
    await this.client?.close().catch(() => undefined);
    for (const b of this.broadcasts.values()) b.wake?.();
    await this.server?.stop().catch(() => undefined);
  }

  private async resolveContract(): Promise<ServiceInterface> {
    if (this.options.ownContract) {
      const read = deserializeFromXmi(this.options.ownContract, 'ddsr-flow:own-contract.xmi');
      const roots = (Array.isArray(read) ? read : [read]) as EObject[];
      const own = roots.find((r) => r.eClass().getName() === 'ServiceInterface');
      if (!own) throw new Error('ownContract holds no services:ServiceInterface');
      return own as unknown as ServiceInterface;
    }
    if (!this.options.contract) throw new Error('a provider needs a contract or an ownContract');
    // A fresh, private copy of the catalog: the contract is moved into the published document.
    const messaging = new Messaging({ brokerUrl: this.options.brokerUrl, catalogStore: 'private' });
    const registry = await messaging.registry(true).finally(() => messaging.close());
    const found = toArray<ServiceInterface>(registry.catalog).find((c) => c.name === this.options.contract);
    if (!found) throw new Error(`contract ${this.options.contract} is not in the catalog of ${this.options.brokerUrl}`);
    return found;
  }
}

export type { ServiceImplementation, ServiceProvider };
