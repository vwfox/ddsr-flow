// The editor parts of the engine bundles the server has (docs/engine-spi.md §6, "Beitrag für den
// Editor"). Each bundle brings an EditorBundle (export "./editor" of its package): its contribution
// (EPackages, palette entries as data, inspector panel ids, languages, validation part), the
// EPackage objects of its classes, the code of palette entries that need more than data, its
// inspector panels (Vue components, loaded on first use), texts and shapes for the canvas. The editor
// builds from these: the package registry (what is a known class), the palette, the inspector, the
// registry it validates with (handlers, languages and type rules of the bundles). A bundle that is
// not there gives none of it; its elements in a model are unknown (unknown.ts).
import { shallowRef, type Component } from 'vue';
import type { EClass, EObject, EPackage } from '@emfts/core';
import { FlowBindPackage, FlowDiPackage, FlowPackage, type FlowNode } from '@ddsr-flow/model/core';
import { SERVICES_NS, servicesPackage } from '@ddsr-flow/catalog';
import type { EditorContribution, EngineRegistry, InspectorContribution, LanguageContribution } from '@ddsr-flow/engine';
import { registryWith } from '@ddsr-flow/engine/registry';
import type { FlowDocument } from './document';
import type { Ports } from './ops';
import type { SequenceFlow } from '@ddsr-flow/model/core';
import type { WireType } from './types';
import type { LiveSelection } from './live-view';

/** The TSM service id of an editor part (TSM module "<bundle>/editor"). */
export const EDITOR_BUNDLE_SERVICE = 'flow.editor.bundle';

/** An inspector panel of a bundle: its component (loaded on first use) and when it shows. */
export interface PanelDef {
  load(): Promise<{ default: Component } | Component>;
  /** Shown only when true (in addition to the class of the inspector entry). */
  when?(o: EObject): boolean;
  /** Place in the inspector (smaller: higher). */
  order?: number;
}

/** What a text on the canvas may need from the editor. */
export interface CanvasContext {
  /** The label of a Node-RED node type (from the runtime of the server). */
  redLabel?(type: string): string | undefined;
  /** The colour of a Node-RED node type (from the runtime of the server). */
  redColor?(type: string): string | undefined;
}

/** A point, relative to the top left corner of a node (shapes) or absolute (canvas). */
export interface Point { x: number; y: number }
export interface Size { w: number; h: number }

/** One end of a wire at a node: where it leaves (out) or arrives (in), and at which port. */
export interface PortEnd {
  side: 'in' | 'out';
  /** The port key (op:<operation>…, instance.ts portKey) when the wire names an operation. */
  key?: string;
  /** An output of a node with several outputs (Node-RED: '0' = the first). */
  sourcePort?: string;
  /** A named input of a node with several inputs (side in; a state machine: transition, event). */
  targetPort?: string;
  /** From the exception output of the node. */
  exception?: boolean;
}

/** An output handle of the generic shape (right border, relative y). */
export interface OutHandle { y: number; port?: string; title: string }

/**
 * What the canvas gives the components of a shape (prop canvas): the state of the canvas and the
 * gestures the core keeps (select, drag, connect-by-drag). Reading a property is reactive.
 */
export interface ShapeCanvas {
  readonly doc: FlowDocument;
  /** Changes with every change of the model (re-read derived values). */
  readonly rev: number;
  readonly selected: EObject | undefined;
  /** Live state of the boxes while the engine runs the model: by box id, the ids of the active instances. */
  readonly activity: Record<string, string[]> | undefined;
  /** While a wire is drawn: the type it carries (inputs show whether they take it). */
  readonly linkType: WireType | undefined;
  /** The problems of a node as tooltip text (empty: none). */
  tooltip(n: FlowNode): string;
  /** The text under the name of a node (the bundles' subtitle, else the core's). */
  subtitle(n: FlowNode): string;
  /** Mouse down on the body of a node: select it and start to move it. */
  nodeDown(n: FlowNode, e: MouseEvent): void;
  /** Mouse up on a node: ends a wire that is drawn (at the node, without a port). */
  nodeUp(n: FlowNode): void;
  select(o: EObject | undefined): void;
  /** Starts a wire at a node (at an output port, the exception output, …). */
  startWire(n: FlowNode, ports: Ports, e: MouseEvent): void;
  /** Ends a wire that is drawn at a node, with the ports of its input (targetElement). */
  endWire(n: FlowNode, ports?: Ports): void;
  /** The canvas events the core passes on: open (double click), ports (⚙ of a box), selector (badge of a box). */
  emit(event: 'open' | 'ports' | 'selector', n: FlowNode): void;
  /** A click on an instance chip or a token of the live view. */
  live(selection: LiveSelection): void;
}

/** What a rule of connect() sees: the wire that is to be drawn (docs/engine-spi.md §6, "Drähte"). */
export interface ConnectContext {
  readonly doc: FlowDocument;
  readonly from: FlowNode;
  readonly to: FlowNode;
  readonly ports: Ports;
  /** The wires of the container of from (rules of the stage outputs: the container is checked). */
  flows(): SequenceFlow[];
  /** The output handles of a node (its shape). */
  handles(n: FlowNode): OutHandle[];
}

/** A rule of connect(): undefined = no objection, else the reason in German (shown to the user). */
export interface ConnectRule {
  /**
   * ports: before the generic BPMN rules (same container, start/end events) — where a wire may
   * start and end at the node; outputs: after the type check — how many wires leave a node.
   */
  stage: 'ports' | 'outputs';
  /** Order inside the stage (smaller: first); the first reason wins. */
  order: number;
  check(ctx: ConnectContext): string | undefined;
}

/**
 * The wires of the classes of a bundle (docs/engine-spi.md §6, "Drähte"): the types of the ports
 * of its nodes and the rules of connect() for them. The core keeps the generic BPMN rules (no wire
 * to itself, same container, no input at a start event, no output at an end event, type check,
 * no wire twice) and the types of the BPMN nodes (manual start, pass-through of gateways and events).
 */
export interface WireContribution {
  /** The type of what node gives at an output (element/feature: the port); undefined: not a node of this bundle. */
  outputType?(node: FlowNode, element?: EObject, feature?: EObject): WireType | undefined;
  /** The type an input of node takes (element: the port); undefined: not a node of this bundle. */
  inputType?(node: FlowNode, element?: EObject): WireType | undefined;
  /** Class names whose nodes give what they take (the type of their input passes through). */
  passThrough?: string[];
  /**
   * First of all: a wire from a special output of a node is a wire from another node (the
   * exception output of a box: its error boundary event). The new source and its ports, or the
   * reason why not; undefined: not this case.
   */
  redirect?(ctx: ConnectContext): { from: FlowNode; ports: Ports } | string | undefined;
  /** A wire from a port of the node to a port of the same node is allowed (a box, an instance). */
  selfWire?(node: FlowNode, ports: Ports): boolean;
  /** The rules for its nodes. */
  rules?: ConnectRule[];
}

/** A lazily loaded Vue component of a shape. */
export type ShapeComponent = () => Promise<{ default: Component } | Component>;

/**
 * The shape of the nodes of a class on the canvas (docs/engine-spi.md §6, "Formen"). Without a
 * shape a node is drawn as the generic BPMN shape of the core (event, gateway, task). The core
 * keeps wires, drag, selection and connect-by-drag; it asks the shape for size, ports and handles.
 * All functions are pure (no Vue): the geometry works in tests without the bundles' components.
 */
export interface ShapeDef {
  /** Draws the whole node instead of the generic shape. Props: node, box, cls, rev, subtitle, canvas (ShapeCanvas). */
  body?: ShapeComponent;
  /** Draws the inside of the generic shape instead of name and subtitle. Same props. */
  inner?: ShapeComponent;
  /** Drawn in the live layer while the engine runs the model. Props: node, box, live, focus, selection, now, canvas. */
  live?: ShapeComponent;
  /** Shapes with a body are drawn in this order (smaller: below). */
  layer?: number;
  /** The size of the node (default: the size of a task). */
  size?(node: FlowNode): Size;
  /** Where a wire attaches, relative to the node (undefined: the middle of the left or right side). */
  port?(node: FlowNode, end: PortEnd, size: Size): Point | undefined;
  /** The output handles of the generic shape (default: one in the middle; an empty list: no output). */
  outputs?(node: FlowNode, size: Size): OutHandle[];
  /** A node attached to a node of this shape that the shape draws itself (e.g. a boundary event): its point relative to the host. */
  attached?(node: FlowNode, host: FlowNode, size: Size): Point | undefined;
  /** The fill of the generic shape. */
  fill?(node: FlowNode, ctx: CanvasContext): string | undefined;
  /** The generic shape has a ▶ that makes the runtime send a message (Node-RED inject). */
  inject?(node: FlowNode): boolean;
}

/** The editor part of a bundle. */
export interface EditorBundle {
  contribution: EditorContribution;
  /** The bundles it needs (contribution.bundle ids): without one of them it is not used (ddsr needs instances). */
  requires?: string[];
  /** The EPackages of the bundle: the editor registry knows their classes. */
  epackages?: EPackage[];
  /** Palette entries (by key) whose element needs more than the data of the entry. */
  create?: Record<string, (doc: FlowDocument) => FlowNode>;
  /** The inspector panels the bundle brings, by panel id. */
  panels?: Record<string, PanelDef>;
  /** The text under the name of a node on the canvas, for the classes of the bundle (undefined: not mine). */
  subtitle?(node: FlowNode, ctx: CanvasContext): string | undefined;
  /** The text of an event definition on the canvas (undefined: not mine). */
  definitionText?(def: EObject, owner: FlowNode): string | undefined;
  /** The shapes of its classes on the canvas, by class key (nsURI#Name; subclasses use it too). */
  shapes?: Record<string, ShapeDef>;
  /** The types of the ports of its nodes and the rules of connect() for them. */
  wires?: WireContribution;
}

/** The core editor (BPMN): its own panels, by the same rules as the bundles. */
const core: EditorBundle = {
  contribution: {
    bundle: '@ddsr-flow/editor',
    packages: [],
    palette: [],
    inspector: [
      { classKey: 'http://eclipse.org/fennec/flow/1.0#EventBasedGateway', panel: 'operator' },
      { classKey: 'http://eclipse.org/fennec/flow/1.0#ParallelGateway', panel: 'operator' },
      { classKey: 'http://eclipse.org/fennec/flow/1.0#ManualEventDefinition', panel: 'trigger' },
      { classKey: 'http://eclipse.org/fennec/flow/1.0#TimerEventDefinition', panel: 'timer' },
    ],
  },
  panels: {
    operator: { load: () => import('./components/OperatorPanel.vue'), order: 40 },
    trigger: { load: () => import('./components/TriggerPanel.vue'), order: 50 },
    // the timer of a start or a wait (not the deadline of a box: it has its own form)
    timer: { load: () => import('./components/TimerPanel.vue'), order: 45, when: (o) => ['StartEvent', 'IntermediateCatchEvent'].includes(o.eClass().getName() ?? '') },
  },
};

/** The packages every model has: flow (BPMN), its display and binding model, the contracts of the catalog. */
const CORE_PACKAGES = (): EPackage[] => [FlowPackage.eINSTANCE, FlowDiPackage.eINSTANCE, FlowBindPackage.eINSTANCE, servicesPackage()];

const loaded = shallowRef<readonly EditorBundle[]>([]);
let registry: EngineRegistry | undefined;
let packages: Map<string, EPackage> | undefined;
let shapeCache = new WeakMap<EClass, ShapeDef | null>();

/** The editor parts of the bundles, as loaded (the order of the server). Reactive. */
export const editorBundles = loaded;

/**
 * The editor parts that can be used: each whose required bundles are there (and usable themselves).
 * A bundle that goes (TSM) takes the bundles that need it with it.
 */
export function usable(list: readonly EditorBundle[]): EditorBundle[] {
  let out = [...list];
  for (let changed = true; changed;) {
    const ids = new Set(out.map((b) => b.contribution.bundle));
    const next = out.filter((b) => (b.requires ?? []).every((r) => ids.has(r)));
    changed = next.length !== out.length;
    out = next;
  }
  return out;
}

/** Sets the editor parts of the bundles (bundle-loader.ts; tests); a part without the bundles it needs is left out. */
export function useEditorBundles(list: readonly EditorBundle[]): void {
  loaded.value = usable(list);
  registry = undefined;
  packages = undefined;
  shapeCache = new WeakMap();
}

/** The core editor and the bundles. */
const all = (): EditorBundle[] => [core, ...loaded.value];

/** The contributions of the loaded bundles. */
export const contributions = (): EditorContribution[] => loaded.value.map((b) => b.contribution);

/** The registry the editor validates with: the core of the engine and the validation parts of the bundles. */
export function editorRegistry(): EngineRegistry {
  return registry ??= registryWith(...contributions().flatMap((c) => (c.validation ? [c.validation] : [])));
}

/** The EPackage registry of the editor: the core packages and those of the bundles, by nsURI. */
export function editorPackages(): Map<string, EPackage> {
  if (!packages) {
    packages = new Map<string, EPackage>([[SERVICES_NS, servicesPackage()]]);
    for (const p of [...CORE_PACKAGES(), ...loaded.value.flatMap((b) => b.epackages ?? [])]) packages.set(p.getNsURI()!, p);
  }
  return packages;
}

/**
 * The nsURIs of the packages of installed store bundles (their editor parts come from the server,
 * remote-editor.ts): a model with an element of one of them runs in the engine, as on the server
 * (FlowServer.isEngineModel counts the packages of active JavaScript store bundles).
 */
export const storePackages = new Set<string>();

/** True when the editor knows the classes of this namespace (core or a loaded bundle). */
export const isKnownNamespace = (nsURI: string | undefined): boolean => !!nsURI && editorPackages().has(nsURI);

/** The class of a key nsURI#Name, when its package is known. */
export function classOf(classKey: string): EClass | undefined {
  const [ns, name] = classKey.split('#');
  const c = editorPackages().get(ns)?.getEClassifier(name);
  return c && 'getESuperTypes' in c ? (c as EClass) : undefined;
}

/**
 * A new object of a class nsURI#Name, made by the factory of its package. The generated classes
 * of a bundle come with its editor part (docs/engine-spi.md §6): the core makes objects of their
 * classes only this way, never with a generated factory of a bundle.
 */
export function newObject<T = EObject>(classKey: string): T {
  const c = classOf(classKey);
  if (!c) throw new Error(`Class ${classKey} is not known in the editor (is a bundle missing?)`);
  return c.getEPackage()!.getEFactoryInstance()!.create(c) as unknown as T;
}

/** The expression languages of the loaded bundles (URI, label, selectInstance). */
export const languages = (): LanguageContribution[] => contributions().flatMap((c) => c.languages ?? []);
/** The language with this URI, as a loaded bundle brings it. */
export const languageOf = (uri: string): LanguageContribution | undefined => languages().find((l) => l.uri === uri);

/** True when o's class is the class of key (nsURI#Name) or a subclass of it. */
function isOfClass(o: EObject, classKey: string): boolean {
  const [ns, name] = classKey.split('#');
  const c = o.eClass();
  return [c, ...c.getEAllSuperTypes()].some((x) => x.getName() === name && x.getEPackage()?.getNsURI() === ns);
}

/** True when an inspector entry applies to o: its class, or an event definition of o of that class. */
function applies(o: EObject, entry: InspectorContribution): boolean {
  if (isOfClass(o, entry.classKey)) return true;
  const defs = (o as unknown as { eventDefinitions?: { toArray(): EObject[] } }).eventDefinitions?.toArray() ?? [];
  return defs.some((d) => isOfClass(d, entry.classKey));
}

/** A panel of the inspector for an object: its id and definition. */
export interface PanelUse { id: string; def: PanelDef; bundle: string }

/**
 * The panels of the inspector for an object: from the inspector entries of the core and of the
 * loaded bundles whose class fits, each panel id once, in their order. A panel id whose component
 * no loaded bundle brings is left out.
 */
export function panelsFor(o: EObject | undefined): PanelUse[] {
  if (!o) return [];
  const bundles = all();
  const defs = new Map<string, { def: PanelDef; bundle: string }>();
  for (const b of bundles) for (const [id, def] of Object.entries(b.panels ?? {})) if (!defs.has(id)) defs.set(id, { def, bundle: b.contribution.bundle });
  const out = new Map<string, PanelUse>();
  for (const b of bundles) {
    for (const entry of b.contribution.inspector) {
      if (out.has(entry.panel) || !applies(o, entry)) continue;
      const d = defs.get(entry.panel);
      if (!d || (d.def.when && !d.def.when(o))) continue;
      out.set(entry.panel, { id: entry.panel, ...d });
    }
  }
  return [...out.values()].sort((a, b) => (a.def.order ?? 100) - (b.def.order ?? 100));
}

/** The subtitle of a node from the bundles (undefined: no bundle has one). */
export function bundleSubtitle(node: FlowNode, ctx: CanvasContext): string | undefined {
  for (const b of loaded.value) {
    const s = b.subtitle?.(node, ctx);
    if (s !== undefined) return s;
  }
  return undefined;
}

/** The text of an event definition from the bundles (undefined: no bundle has one). */
export function bundleDefinitionText(def: EObject, owner: FlowNode): string | undefined {
  for (const b of loaded.value) {
    const s = b.definitionText?.(def, owner);
    if (s !== undefined) return s;
  }
  return undefined;
}

/** The wire contributions of the loaded bundles, in their order. */
export function wireContributions(): WireContribution[] {
  return loaded.value.flatMap((b) => (b.wires ? [b.wires] : []));
}

/** The shape of a class key from the loaded bundles (exactly this key), or undefined. */
export function shapeFor(classKey: string): ShapeDef | undefined {
  for (const b of loaded.value) {
    const d = b.shapes?.[classKey];
    if (d) return d;
  }
  return undefined;
}

/**
 * The shape of a node: of its class, else of the nearest superclass that has one (from the loaded
 * bundles). undefined: the generic shape of the core. An element of a missing bundle is a
 * placeholder of a core class (unknown.ts) and has none.
 */
export function shapeOf(o: EObject | FlowNode | undefined): ShapeDef | undefined {
  if (!o) return undefined;
  void loaded.value; // reactive: a bundle that comes or goes changes the shapes
  const c = (o as EObject).eClass?.();
  if (!c) return undefined;
  const cached = shapeCache.get(c);
  if (cached !== undefined) return cached ?? undefined;
  let found: ShapeDef | undefined;
  for (const x of [c, ...[...c.getEAllSuperTypes()].reverse()]) {
    found = shapeFor(`${x.getEPackage()?.getNsURI()}#${x.getName()}`);
    if (found) break;
  }
  shapeCache.set(c, found ?? null);
  return found;
}
