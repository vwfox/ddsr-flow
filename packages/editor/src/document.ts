// The open flow model. Every EMF notification anywhere in it bumps `rev`, so views recompute
// through the model's own notifications (no second state next to the model). Validation runs
// on demand (the view debounces it).
import { ref, type Ref } from 'vue';
import { EContentAdapter, type EObject, type Notification } from '@emfts/core';
import {
  FlowFactory, attachBinding, attachDiagram, bindingModelOf, brokersOf, diagramOf, hasLegacyNamespaces, loadFlow, migrateNamespaces, saveFlow, saveXmi,
  type Broker, type Definitions, type FlowBinding, type FlowDiagram, type FlowTexts, type FlowElementsContainer, type FlowNode, type Process, type SequenceFlow,
} from '@ddsr-flow/model/core';
import { ContractsResource, servicesPackage } from '@ddsr-flow/catalog';
import { validate, type Problem } from '@ddsr-flow/m2t';
import { validateForEngine } from './engine-registry';
import { isKnownNamespace, storePackages } from './editor-bundles';
import {
  extractUnknown, hasUnknown, lossesOf, lostHrefs, restoreAttributes, restoreProxyTypes, restoreUnknown, type KeptAttribute, type KeptUnknown, type UnknownElement,
} from './unknown';

/** The message when a save would lose something (German, problem list and save button). */
export const SAVE_LOCKED = 'Save is locked: references to unknown elements (is a bundle missing?)';
import type { TypeOracle } from '@ddsr-flow/engine/validate';
import { isClockTimer } from '@ddsr-flow/engine/schedule';
import { ENGINE_ONLY, isReplaceSet } from '@ddsr-flow/engine';
import { typeProblems } from './types.js';

export const kind = (o: EObject | undefined) => o?.eClass().getName() ?? '';

/** true when o's class is name or a subclass of it. */
export function isA(o: EObject | undefined, name: string): boolean {
  if (!o) return false;
  const c = o.eClass();
  return c.getName() === name || c.getEAllSuperTypes().some((s) => s.getName() === name);
}

type Adaptable = EObject & { eAdapters(): unknown[]; eAdapterAdd?(a: unknown): void; eAdapterRemove?(a: unknown): void };

/** One adapter on every object of the model (as @emfts/uimodel-composer useModelTick does). */
class Tick extends EContentAdapter {
  constructor(private readonly bump: (n: Notification) => void, private readonly roots: () => EObject[]) { super(); }
  override notifyChanged(n: Notification): void {
    try { super.notifyChanged(n); } catch { /* containment bookkeeping is redone below */ }
    if (n.isTouch?.()) return;
    for (const r of this.roots()) this.attach(r);
    this.bump(n);
  }
  attach(root: EObject): void {
    for (const o of [root, ...root.eAllContents()] as Adaptable[]) {
      if (o.eAdapters().includes(this)) continue;
      if (o.eAdapterAdd) o.eAdapterAdd(this); else o.eAdapters().push(this);
    }
  }
  detach(root: EObject): void {
    for (const o of [root, ...root.eAllContents()] as Adaptable[]) {
      if (o.eAdapterRemove) { o.eAdapterRemove(this); continue; }
      const list = o.eAdapters();
      const i = list.indexOf(this);
      if (i >= 0) list.splice(i, 1);
    }
  }
}

/**
 * The open flow: the flow model (.xmi, deployed, no layout, no broker), its display model
 * (.flowdi, a Shape per placed node) and its binding model (.flowbind, the brokers and which
 * element uses which). All three sit in one resource set; positions are read and written through
 * the diagram (ops.ts boxOf/placeAt), brokers through the binding model (brokerFor, setBinding).
 */
export class FlowDocument {
  /** Bumped on every change of the model or of its diagram. */
  readonly rev: Ref<number> = ref(0);
  /** The display model of the flow. */
  readonly diagram: FlowDiagram;
  /** The binding model of the flow (brokers; deployed with the flow model). */
  readonly binding: FlowBinding;
  /** True when positions or brokers came from an old flow model (save writes all three documents). */
  readonly migrated: boolean;
  private readonly tick = new Tick((n) => { this.recording?.push(n); this.rev.value++; }, () => this.roots());
  /** The changes of the step that runs now (change, begin … commit), else undefined. */
  private recording: Notification[] | undefined;
  private recordingLabel = '';
  private readonly undoStack: Step[] = [];
  private readonly redoStack: Step[] = [];
  /** Bumped when the undo history changes (canUndo, canRedo). */
  readonly history: Ref<number> = ref(0);
  /** The elements of unknown classes (no bundle for them): their placeholders and their raw XML (unknown.ts). */
  readonly unknown = new Map<EObject, UnknownElement>();
  private readonly kept: KeptUnknown | undefined;
  /** The binding model as it was stored, when it has classes of a missing bundle: saved unchanged. */
  readonly keptBinding: string | undefined;
  /** Reference attributes the editor could not resolve (into an unknown element): written back on save. */
  private keptAttributes: KeptAttribute[] = [];
  /** Set when a save would lose something the editor cannot keep: saving is refused (toFiles throws). */
  saveLock: string | undefined;

  constructor(readonly defs: Definitions, readonly contracts: ContractsResource = new ContractsResource(), diagram?: FlowDiagram, migrated = false, binding?: FlowBinding,
    kept?: { unknown?: KeptUnknown; binding?: string }) {
    this.diagram = diagram ?? diagramOf(defs as unknown as EObject) ?? attachDiagram(defs as unknown as EObject, { contracts });
    this.binding = binding ?? bindingModelOf(defs as unknown as EObject) ?? attachBinding(defs as unknown as EObject, { contracts });
    this.migrated = migrated;
    this.kept = kept?.unknown?.elements.length ? kept.unknown : undefined;
    this.keptBinding = kept?.binding;
    const byId = new Map(this.all().map((o) => [(o as { id?: string }).id, o]));
    for (const u of this.kept?.elements ?? []) { const o = byId.get(u.id); if (o) this.unknown.set(o, u); }
    for (const r of this.roots()) this.tick.attach(r);
  }

  private roots(): EObject[] {
    return [this.defs, this.diagram, this.binding] as unknown as EObject[];
  }

  /**
   * Opens a flow from its documents: the flow model and (when there are) its display model and its
   * binding model. An old flow model opens too: x/y move into the diagram, ddsr:Broker and the
   * broker of the DDSR elements into the binding model.
   */
  static parse(xmi: string, flowdi?: string, name?: string, flowbind?: string): FlowDocument {
    servicesPackage(); // an own contract (DdsrProvider.ownContract) is a services:ServiceInterface
    const contracts = new ContractsResource();
    // classes of packages the editor does not know (no bundle for them) stay as raw XML (unknown.ts)
    const stored = migrateNamespaces(xmi);
    const { xmi: known, kept } = extractUnknown(stored, isKnownNamespace);
    const binding = flowbind && hasUnknown(migrateNamespaces(flowbind), isKnownNamespace) ? flowbind : undefined;
    const files = loadFlow(known, flowdi, { contracts, name, flowbind });
    if (kind(files.defs) !== 'Definitions') throw new Error('not a flow model (root must be flow:Definitions)');
    const doc = new FlowDocument(files.defs as unknown as Definitions, contracts, files.diagram, files.migrated || hasLegacyNamespaces(xmi), files.binding, { unknown: kept, binding });
    if (doc.kept) doc.checkLosses(stored, flowdi, flowbind, name);
    return doc;
  }

  /**
   * With unknown elements: saves once and compares with the stored documents. A reference attribute
   * that did not resolve is kept and written back; any other loss locks saving (nothing is written).
   */
  private checkLosses(stored: string, flowdi: string | undefined, flowbind: string | undefined, name?: string): void {
    const first = this.toFiles(name);
    const losses = lossesOf(stored, first.xmi);
    this.keptAttributes = losses.attributes;
    const lost = [
      ...losses.lost,
      ...lostHrefs(flowdi, first.flowdi).map((h) => `Diagram ${h}`),
      ...(this.keptBinding ? [] : lostHrefs(flowbind, first.flowbind).map((h) => `Binding ${h}`)),
    ];
    if (lost.length) this.saveLock = `${SAVE_LOCKED} – ${lost.slice(0, 3).join(', ')}${lost.length > 3 ? ` (+${lost.length - 3})` : ''}`;
  }

  /** The kept element of a placeholder, when o stands for an element of an unknown class. */
  unknownOf(o: unknown): UnknownElement | undefined {
    return this.unknown.get(o as EObject);
  }

  /** A new model with one empty process. */
  static create(id: string, name = id): FlowDocument {
    const f = FlowFactory.eINSTANCE;
    const defs = f.createDefinitions();
    defs.id = id;
    defs.name = name;
    const p = f.createProcess();
    p.id = `${id}-process`;
    p.name = name;
    p.isExecutable = true;
    defs.rootElements.add(p);
    const contracts = new ContractsResource();
    const diagram = attachDiagram(defs as unknown as EObject, { contracts, name: id });
    const binding = attachBinding(defs as unknown as EObject, { contracts, name: id });
    return new FlowDocument(defs, contracts, diagram, false, binding);
  }

  /**
   * The catalog(s) of the model's brokers: references to contracts and operations resolve
   * against them from now on (they stay references by name when saved).
   */
  useCatalog(...documents: string[]): void {
    this.contracts.fill(...documents);
    this.rev.value++;
  }

  dispose(): void {
    for (const r of this.roots()) this.tick.detach(r);
  }

  get name(): string { return this.defs.id ?? 'flow'; }

  /** The flow model (the document that is deployed): no layout in it. */
  toXmi(): string {
    // Saved from its own resource: its resource set holds the contracts, so references stay resolvable.
    const resource = (this.defs as unknown as EObject).eResource() as unknown as { saveToString?(): string } | null;
    const xmi = resource?.saveToString ? resource.saveToString() : saveXmi(this.defs as unknown as EObject);
    return this.kept ? restoreAttributes(restoreUnknown(xmi, this.kept), this.keptAttributes) : xmi;
  }

  /**
   * The three documents for storing under a name: the flow model, the display model and the
   * binding model, whose references point to <name>.xmi. Shapes and bindings of removed elements
   * are dropped.
   */
  toFiles(name: string = this.name): FlowTexts {
    if (this.saveLock) throw new Error(this.saveLock);
    const texts = saveFlow({ defs: this.defs as unknown as EObject, diagram: this.diagram, binding: this.binding }, name);
    if (!this.kept) return texts;
    // elements of unknown classes go back as they were, with the references into them; so does a
    // binding model with classes of a missing bundle; proxies of placeholders keep their type
    return {
      xmi: restoreAttributes(restoreUnknown(texts.xmi, this.kept), this.keptAttributes),
      flowdi: restoreProxyTypes(texts.flowdi, this.kept),
      flowbind: this.keptBinding ?? restoreProxyTypes(texts.flowbind, this.kept),
    };
  }

  // --- undo: the editor's edits (place, connect, move, paste, duplicate, delete) as steps --------
  // A step is the list of the model's notifications while it ran (all three documents); undo applies
  // them backwards, redo forwards. Edits in the inspector are not steps: undo does not take them back.

  /** Runs edits as one step of the undo history (nested: part of the outer step). */
  change<T>(label: string, edit: () => T): T {
    if (this.recording) return edit();
    this.begin(label);
    try { return edit(); } finally { this.commit(); }
  }

  /** Starts a step that ends with commit (a drag: from mouse down to mouse up). */
  begin(label: string): void {
    if (this.recording) return;
    this.recording = [];
    this.recordingLabel = label;
  }

  /** Ends the step: when something changed, it goes onto the undo history (and redo is cleared). */
  commit(): void {
    const changes = this.recording;
    this.recording = undefined;
    if (!changes?.length) return;
    this.undoStack.push({ label: this.recordingLabel, changes });
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
    this.history.value++;
  }

  get canUndo(): boolean { void this.history.value; return this.undoStack.length > 0; }
  get canRedo(): boolean { void this.history.value; return this.redoStack.length > 0; }
  /** The name of the step that undo takes back, if any. */
  get undoLabel(): string | undefined { void this.history.value; return this.undoStack[this.undoStack.length - 1]?.label; }
  get redoLabel(): string | undefined { void this.history.value; return this.redoStack[this.redoStack.length - 1]?.label; }

  /** Takes back the last step; returns its name (undefined: nothing to undo). */
  undo(): string | undefined {
    this.commit();
    const step = this.undoStack.pop();
    if (!step) return undefined;
    for (let i = step.changes.length - 1; i >= 0; i--) replay(step.changes[i], false);
    this.redoStack.push(step);
    this.history.value++;
    return step.label;
  }

  /** Does the last undone step again; returns its name. */
  redo(): string | undefined {
    this.commit();
    const step = this.redoStack.pop();
    if (!step) return undefined;
    for (const n of step.changes) replay(n, true);
    this.undoStack.push(step);
    this.history.value++;
    return step.label;
  }

  /** The brokers of the binding model. */
  brokers(): Broker[] {
    return brokersOf(this.binding);
  }

  /**
   * Validation of the model, and wires whose value does not fit their input (needs the catalog to know the types).
   * With the types of the catalog (oracleFromCatalog), the engine's checks that need them run here too, as on
   * the server after saving: strict types at the boxes, "Possible loop".
   */
  problems(types?: TypeOracle): Problem[] {
    // models with instance sources or boxes run in the engine: its structure check, not the Node-RED transformation's
    const structure = this.usesEngine() ? validateForEngine(this.defs, { types }) : validate(this.defs);
    if (!this.unknown.size) return [...structure, ...typeProblems(this.all())];
    // a placeholder: one finding of its own instead of what the checks say about the stand-in class
    const all = new Set(this.all());
    const at = (o: EObject) => (isA(o, 'EventDefinition') ? o.eContainer() ?? o : o) as unknown as { id?: string };
    const placeholders = new Set([...this.unknown.keys()].map((o) => (o as { id?: string }).id));
    const own: Problem[] = [...this.unknown].filter(([o]) => all.has(o)).map(([o, u]) => ({
      severity: 'error', element: at(o).id ?? u.id, message: `${u.type.split(':').pop()}: unknown (is a bundle missing?) – save keeps it unchanged`,
    }));
    const lock: Problem[] = this.saveLock ? [{ severity: 'error', element: this.defs.id ?? '', message: this.saveLock }] : [];
    return [...lock, ...own, ...[...structure, ...typeProblems(this.all())].filter((p) => !placeholders.has(p.element))];
  }

  /** True when the model has instance sources, boxes, log nodes, manual starts or a set with an empty path (the server deploys it to the engine). */
  usesEngine(): boolean {
    if (this.unknown.size) return true; // an element of a bundle: the engine runs it
    // an element of a package of an installed store bundle: the engine runs it (as on the server)
    if (storePackages.size && this.all().some((o) => storePackages.has(o.eClass().getEPackage()?.getNsURI() ?? ''))) return true;
    return this.all().some((o) => isA(o, 'InstanceSource') || isA(o, 'InstanceBox') || isA(o, 'LogTask') || isA(o, 'FilterTask') || isA(o, 'ManualEventDefinition')
      || isA(o, 'SerializeTask') || isA(o, 'CastTask')
      // the other classes that only the engine runs (signals, state machines, forms and pages, …)
      || ENGINE_ONLY.some((k) => isA(o, k))
      // a timer at times of day (cron, timeDate, a repeat with a start date): only the engine runs it
      || (kind(o) === 'TimerEventDefinition' && isClockTimer(o as never))
      // a set node with an empty path (replace the whole value with a typed value): only the engine runs it
      || isReplaceSet(o));
  }

  processes(): Process[] {
    return this.defs.rootElements.toArray().filter((r) => kind(r as unknown as EObject) === 'Process') as unknown as Process[];
  }

  rootsOf(name: string): EObject[] {
    return this.defs.rootElements.toArray().filter((r) => isA(r as unknown as EObject, name)) as unknown as EObject[];
  }

  /** Every object of the model, the definitions included. */
  all(): EObject[] {
    const root = this.defs as unknown as EObject;
    return [root, ...root.eAllContents()];
  }

  /** A fresh id of the form prefix-n (unique in the flow model and the binding model). */
  newId(prefix: string): string {
    const binding = this.binding as unknown as EObject;
    const used = new Set([...this.all(), binding, ...binding.eAllContents()].map((o) => (o as { id?: string }).id).filter(Boolean));
    for (let n = 1; ; n++) if (!used.has(`${prefix}-${n}`)) return `${prefix}-${n}`;
  }

  byId(id: string): EObject | undefined {
    return this.all().find((o) => (o as { id?: string }).id === id);
  }
}

/** One step of the undo history. */
interface Step { label: string; changes: Notification[] }
const UNDO_LIMIT = 100;

type List = { size(): number; addAt(i: number, o: unknown): void; remove(o: unknown): boolean; set(i: number, o: unknown): unknown; move(to: number, from: number): unknown; indexOf?(o: unknown): number };

/** Applies one recorded change again (forward) or its opposite (backward). */
function replay(n: Notification, forward: boolean): void {
  const o = n.getNotifier() as EObject | undefined;
  const f = n.getFeature();
  if (!o || !f || typeof (o as { eGet?: unknown }).eGet !== 'function') return;
  const many = f.isMany();
  const list = () => o.eGet(f) as List;
  const at = (l: List, i: number) => (i >= 0 && i <= l.size() ? i : l.size());
  const oldV = n.getOldValue(), newV = n.getNewValue(), pos = n.getPosition();
  switch (n.getEventType()) {
    case 1: // SET
      if (many) { const l = list(); if (pos >= 0 && pos < l.size()) l.set(pos, forward ? newV : oldV); return; }
      if (forward) o.eSet(f, newV);
      else if ((oldV === null || oldV === undefined) && !n.wasSet()) o.eUnset(f);
      else o.eSet(f, oldV);
      return;
    case 2: // UNSET
      if (forward) o.eUnset(f); else if (!many) o.eSet(f, oldV);
      return;
    case 3: { // ADD
      const l = list();
      if (forward) l.addAt(at(l, pos), newV); else l.remove(newV);
      return;
    }
    case 4: { // REMOVE
      const l = list();
      if (forward) l.remove(oldV); else l.addAt(at(l, pos), oldV);
      return;
    }
    case 5: { // ADD_MANY
      const l = list();
      const items = (newV ?? []) as unknown[];
      if (forward) items.forEach((x, i) => l.addAt(at(l, pos + i), x)); else for (const x of items) l.remove(x);
      return;
    }
    case 6: { // REMOVE_MANY
      const l = list();
      const items = (oldV ?? []) as unknown[];
      if (forward) for (const x of items) l.remove(x);
      else {
        const positions = Array.isArray(newV) ? (newV as number[]) : undefined;
        items.forEach((x, i) => l.addAt(at(l, positions?.[i] ?? pos + i), x));
      }
      return;
    }
    case 7: { // MOVE: old value is the old position
      const l = list();
      if (typeof oldV !== 'number') return;
      if (forward) l.move(pos, oldV); else l.move(oldV, pos);
      return;
    }
    default: return;
  }
}

export function nodesOf(c: FlowElementsContainer): FlowNode[] {
  return c.flowElements.toArray().filter((e) => isA(e as unknown as EObject, 'FlowNode')) as unknown as FlowNode[];
}

export function flowsOf(c: FlowElementsContainer): SequenceFlow[] {
  return c.flowElements.toArray().filter((e) => kind(e as unknown as EObject) === 'SequenceFlow') as unknown as SequenceFlow[];
}

/** The container (process or sub-process) that holds an element. */
export function containerOf(o: EObject): FlowElementsContainer | undefined {
  const c = o.eContainer();
  return c && (isA(c, 'Process') || isA(c, 'SubProcess')) ? (c as unknown as FlowElementsContainer) : undefined;
}
