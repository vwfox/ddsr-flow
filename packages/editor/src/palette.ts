// What can be put on the canvas: the BPMN elements of the core, the entries of the bundles (their
// editor contributions: data, and code where data is not enough) and Node-RED node types (from the
// runtime, when the bundle Node-RED is there). A bundle that is not there gives no entries.
// Instances are not in the palette (decision Markus, 2026-11-17): a class from the view "Modelle"
// becomes an instance box, and the live list of an instance source shows its instances.
import type { EObject } from '@emfts/core';
import {
  FlowFactory, brokerFor, createBroker, setBrokerOf, type Broker, type DdsrInstanceSource, type FlowElementsContainer, type FlowNode,
  type InstanceBox, type SequenceFlow,
  TimerMode,
} from '@ddsr-flow/model/core';
import { JAVASCRIPT } from '@ddsr-flow/m2t';
import { contractRef } from '@ddsr-flow/catalog';
import type { PaletteContribution } from '@ddsr-flow/engine';
import type { NodeType } from './api.js';
import { createRedTask, inEngine, isRedSource, type RedNodeDef } from './red.js';
import { kind, nodesOf, type FlowDocument } from './document.js';
import { classNameOf } from './instance.js';
import { boxOf, connect, placeAt } from './ops.js';
import { newManualStart } from './trigger.js';
import { newEventGateway } from './operators.js';
import { classOf, isKnownNamespace, newObject, type EditorBundle } from './editor-bundles.js';

const f = FlowFactory.eINSTANCE;


const INSTANCES_NS = 'http://eclipse.org/fennec/flow/instances/1.0';
const DDSR_NS = 'http://eclipse.org/fennec/flow/ddsr/1.0';
const RED_NS = 'http://eclipse.org/fennec/flow/red/1.0';

export interface PaletteItem {
  key: string;
  group: string;
  label: string;
  hint?: string;
  /** Place in the palette (core 10, 20, …; bundles say theirs; Node-RED types after all others). */
  order?: number;
  /** Entries of a contract group: the contract (the group shows it as a class diagram). */
  contract?: string;
  /** Shown, not draggable. */
  disabled?: boolean;
  /** Creates the element (without position and container). */
  create(doc: FlowDocument): FlowNode;
}

/**
 * The first broker of the binding model (.flowbind); created when there is none (edit it in the
 * inspector: "Broker: …" or the binding of an instance source).
 */
export function brokerOf(doc: FlowDocument): Broker {
  return doc.brokers()[0] ?? newBroker(doc);
}

/** The broker of the server (GET /api/broker-defaults), for new flows. */
let serverBroker: { url?: string; mqttUrl?: string } = {};
export function setBrokerDefaults(defaults: { url?: string; mqttUrl?: string }): void {
  serverBroker = defaults;
}

/** A new broker in the binding model: the server's own, else with the settings of the local stack. */
export function newBroker(doc: FlowDocument): Broker {
  // the local stack (dev/docker-compose.yml): registry events and calls over its Mosquitto, so
  // instance sources see plugs come and go and push values arrive without editing the broker first;
  // the server's own broker: its events over SSE, which goes with the same login as the catalog
  const settings = serverBroker.url
    ? { url: serverBroker.url, events: 'SSE' as const, ...(serverBroker.mqttUrl ? { transport: 'MESSAGING' as const, mqttUrl: serverBroker.mqttUrl } : {}) }
    : { url: 'http://localhost:18887/ddsr/rest', events: 'MQTT' as const, transport: 'MESSAGING' as const, mqttUrl: 'mqtt://localhost:18830' };
  const b = createBroker({ id: doc.newId('broker'), name: doc.brokers().length ? doc.newId('broker') : 'broker', ...settings });
  doc.binding.bindings.add(b as never);
  return b;
}

/** Binds an element (also one not yet in the model) to a broker of the binding model. */
export function bindBroker(doc: FlowDocument, o: unknown, b: Broker | undefined): void {
  // a provider with an endpoint (its own MQTT transport) keeps it: only the broker of the endpoint changes
  setBrokerOf(o as EObject, b, doc.binding);
}

export function withId<T extends FlowNode>(doc: FlowDocument, n: T, prefix: string, name: string): T {
  n.id = doc.newId(prefix);
  n.name = name;
  return n;
}

export function defId<T extends EObject>(doc: FlowDocument, o: T, prefix: string): T {
  (o as unknown as { id: string }).id = doc.newId(prefix);
  return o;
}

/** The BPMN entries of the core editor (the bundles bring the others). */
export function coreItems(): PaletteItem[] {
  return [
    { key: 'start', group: 'Events', order: 10, label: 'Start', hint: 'at deploy', create: (doc) => withId(doc, f.createStartEvent(), 'start', 'Start') },
    {
      key: 'start-timer', group: 'Events', order: 20, label: 'Start (schedule)', hint: 'every 5 min', create: (doc) => {
        const s = withId(doc, f.createStartEvent(), 'start', 'every 5 min');
        const t = defId(doc, f.createTimerEventDefinition(), 'timer');
        t.timeCycle = 'R/PT5M';
        s.eventDefinitions.add(t);
        return s;
      },
    },
    {
      // a start at times of day: a cron in timeCycle (inspector: time and weekdays)
      key: 'start-clock', group: 'Events', order: 25, label: 'Start (time of day)', hint: 'every day 22:00', create: (doc) => {
        const s = withId(doc, f.createStartEvent(), 'start', 'daily 22:00');
        const t = defId(doc, f.createTimerEventDefinition(), 'timer');
        t.timeCycle = '0 22 * * *';
        s.eventDefinitions.add(t);
        return s;
      },
    },
    { key: 'trigger', group: 'Events', order: 30, label: 'Trigger', hint: 'manual (▶), value true : boolean', create: (doc) => newManualStart((p) => doc.newId(p)) },
    {
      key: 'wait', group: 'Events', order: 40, label: 'Wait', hint: 'timer', create: (doc) => {
        const s = withId(doc, f.createIntermediateCatchEvent(), 'wait', '1 s');
        const t = defId(doc, f.createTimerEventDefinition(), 'timer');
        t.timeDuration = 'PT1S';
        s.eventDefinitions.add(t);
        return s;
      },
    },
    {
      // a wait until a time of day: the next time of the cron (or timeDate)
      key: 'wait-until', group: 'Events', order: 45, label: 'Wait until', hint: 'time of day', create: (doc) => {
        const s = withId(doc, f.createIntermediateCatchEvent(), 'wait', 'until 22:00');
        const t = defId(doc, f.createTimerEventDefinition(), 'timer');
        t.timeCycle = '0 22 * * *';
        s.eventDefinitions.add(t);
        return s;
      },
    },
    {
      // a wait with restart per instance: only the last token of a burst goes on
      key: 'debounce', group: 'Events', order: 50, label: 'Debounce', hint: 'after 1 s of quiet, for each instance', create: (doc) => {
        const s = withId(doc, f.createIntermediateCatchEvent(), 'debounce', 'entprellen 1 s');
        s.timerMode = TimerMode.RESTART;
        const t = defId(doc, f.createTimerEventDefinition(), 'timer');
        t.timeDuration = 'PT1S';
        s.eventDefinitions.add(t);
        return s;
      },
    },
    {
      // no timer: at most one token per period and instance, the others are dropped
      key: 'throttle', group: 'Events', order: 60, label: 'Throttle', hint: 'at most 1 in 5 s, for each instance', create: (doc) => {
        const s = withId(doc, f.createIntermediateCatchEvent(), 'throttle', 'throttle 5 s');
        s.throttle = 'PT5S';
        return s;
      },
    },
    { key: 'end', group: 'Events', order: 70, label: 'End', create: (doc) => withId(doc, f.createEndEvent(), 'end', 'End') },
    { key: 'gateway', group: 'Flow', order: 110, label: 'Gateway', hint: 'exclusive', create: (doc) => withId(doc, f.createExclusiveGateway(), 'gateway', '?') },
    {
      // the first of the catch events after it (a wait, a signal) wins; the others are cancelled
      key: 'event-gateway', group: 'Flow', order: 120, label: 'Event gateway', hint: 'the first event wins (wait, signal)',
      create: (doc) => newEventGateway(doc),
    },
    {
      // one way in: copies; several ways in: waits for one token on each, per instance
      key: 'parallel', group: 'Flow', order: 140, label: 'Parallel / join', hint: 'splits, or waits for all inputs',
      create: (doc) => withId(doc, f.createParallelGateway(), 'parallel', '+'),
    },
    {
      key: 'script', group: 'Flow', order: 160, label: 'Script', hint: 'JavaScript', create: (doc) => {
        const t = withId(doc, f.createScriptTask(), 'script', 'Script');
        t.scriptFormat = JAVASCRIPT;
        t.script = 'return msg;';
        return t;
      },
    },
    {
      key: 'rule', group: 'Flow', order: 210, label: 'Rule', hint: 'event subprocess', create: (doc) => {
        const rule = withId(doc, f.createRule(), 'rule', 'Rule');
        rule.triggeredByEvent = true;
        return rule;
      },
    },
  ];
}

/** Sets an attribute from the data of an entry (an enum literal by its name: the generated enums are their names). */
function setAttribute(o: EObject, name: string, value: string | number | boolean): void {
  const feature = o.eClass().getEStructuralFeature(name);
  if (!feature) throw new Error(`${kind(o)} has no attribute ${name}`);
  o.eSet(feature, value);
}

/** A new object of a class nsURI#Name (its package must be known to the editor). */
function instantiate(classKey: string): EObject {
  const c = classOf(classKey);
  if (!c) throw new Error(`Class ${classKey} is not known in the editor (is a bundle missing?)`);
  return c.getEPackage()!.getEFactoryInstance()!.create(c);
}

/** Creates the element of a palette entry from its data: class, id, name, attributes, expression, event definitions. */
export function createFromEntry(doc: FlowDocument, e: PaletteContribution): FlowNode {
  const o = instantiate(e.classKey);
  const n = o as unknown as FlowNode;
  n.id = doc.newId(e.id);
  if (e.name !== undefined) n.name = e.name;
  for (const [k, v] of Object.entries(e.attributes ?? {})) setAttribute(o, k, v);
  if (e.expression) {
    const x = f.createFormalExpression();
    x.body = e.expression.body;
    if (e.expression.language) x.language = e.expression.language;
    o.eSet(o.eClass().getEStructuralFeature(e.expression.feature)!, x);
  }
  for (const def of e.definitions ?? []) {
    const dObj = instantiate(def.classKey);
    (dObj as unknown as { id: string }).id = doc.newId(`${e.id}-def`);
    for (const [k, v] of Object.entries(def.attributes ?? {})) setAttribute(dObj, k, v);
    (n as unknown as { eventDefinitions: { add(x: EObject): void } }).eventDefinitions.add(dObj);
  }
  return n;
}

/** The palette entries of the bundles: their data, created by their code where they have it. */
export function bundleItems(bundles: readonly EditorBundle[]): PaletteItem[] {
  return bundles.flatMap((b) => b.contribution.palette.map((e) => ({
    key: e.key, group: e.group, label: e.label, hint: e.hint, order: e.order,
    create: (doc: FlowDocument) => (b.create?.[e.key] ?? ((x: FlowDocument) => createFromEntry(x, e)))(doc),
  })));
}

/** The whole palette: core, bundles, Node-RED node types (only with the bundle Node-RED), in their order. */
export function paletteItems(bundles: readonly EditorBundle[], types?: Array<NodeType & Partial<RedNodeDef>>): PaletteItem[] {
  const items = [...coreItems(), ...bundleItems(bundles)].sort((a, b) => (a.order ?? 1000) - (b.order ?? 1000));
  return [...items, ...(isKnownNamespace(RED_NS) ? redItems(types) : [])];
}

/** True when a class from "Modelle" can become a box: the bundles instances and DDSR are there. */
export const canDropClass = (): boolean => isKnownNamespace(INSTANCES_NS) && isKnownNamespace(DDSR_NS);

/**
 * Node types of the runtime that engine models can use (red.ts inEngine): not config nodes, not the
 * ones the engine refuses (catch, status, complete, link, comment, http in/response), not the nodes
 * of node-red-contrib-ddsr. One rule for all models: older Node-RED models with such nodes still
 * open and run, but new ones are not offered. "Quelle" only for nodes that send without an input.
 */
export function redItems(types: Array<NodeType & Partial<RedNodeDef>> | undefined): PaletteItem[] {
  return (types ?? []).filter((t) => inEngine(t)).map((t) => ({
    key: `red:${t.type}`,
    group: `Node-RED ${t.category && t.module === 'node-red' ? t.category : t.module === 'node-red' ? '' : t.module}`.trim(),
    label: t.label ?? t.type,
    hint: [t.label && t.label !== t.type ? t.type : '', isRedSource(t as RedNodeDef) ? 'source' : ''].filter(Boolean).join(' · ') || undefined,
    create: (doc) => createRedTask(doc, t.type, t.fields ? (t as RedNodeDef) : undefined, t.module),
  }));
}

/** Key of a class dragged from the view "Modelle": class:<contract name>. */
export const CLASS_KEY = 'class:';

/**
 * Drop of a class (a DDSR contract) on the canvas: an instance box for that class (selector empty:
 * all instances; ports: only "Instanzen" and "Exception", more with ⚙) at (x, y) in the process.
 * The box gets its instances from the DDSR instance source of the model's broker for that class;
 * when there is none, one is created left of the box.
 */
export function dropClass(doc: FlowDocument, process: FlowElementsContainer, contract: string, x: number, y: number):
  { box: InstanceBox; source: DdsrInstanceSource; wire?: SequenceFlow } {
  const ref = () => doc.contracts.contract(contract) ?? contractRef(contract);
  const short = contract.split('.').pop() ?? contract;
  // the classes come with the editor parts of the bundles instances and DDSR (canDropClass)
  const box = withId(doc, newObject<InstanceBox>(`${INSTANCES_NS}#InstanceBox`), 'box', short);
  box.classifier = ref();
  process.flowElements.add(box);
  placeAt(box, x, y);
  const broker = brokerOf(doc);
  let source = nodesOf(process).find((n) => kind(n as unknown as EObject) === 'DdsrInstanceSource'
    && brokerFor(n as unknown as EObject, doc.binding) === broker && classNameOf(n) === contract) as unknown as DdsrInstanceSource | undefined;
  if (!source) {
    source = withId(doc, newObject<DdsrInstanceSource>(`${DDSR_NS}#DdsrInstanceSource`), 'source', short);
    bindBroker(doc, source, broker);
    source.classifier = ref();
    process.flowElements.add(source);
    // left of the box, by the width of its shape (bundle instances)
    placeAt(source, Math.round(x) - boxOf(source as unknown as FlowNode).w - 120, Math.round(y) + 20);
  }
  const wire = connect(doc, source, box);
  return { box, source, wire: typeof wire === 'string' ? undefined : wire };
}
