<script setup lang="ts">
// The ddsr-flow editor: open/new/save/deploy through the server, canvas per process, palette,
// inspector, problems (live from the model, plus the server's catalog check after saving).
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch, type Component } from 'vue';
import type { EObject } from '@emfts/core';
import type { FlowElementsContainer, FlowNode, Process, SequenceFlow } from '@ddsr-flow/model/core';
import type { Problem } from '@ddsr-flow/m2t';
import type { CatalogModel } from '@ddsr-flow/catalog';
import { Api, type CatalogView, type NodeType, type StoredFlow } from './api';
import { FlowDocument, isA, kind } from './document';
import { connect, containerAt, place, remove, type Ports } from './ops';
import { brokerOf, canDropClass, CLASS_KEY, dropClass, paletteItems, setBrokerDefaults } from './palette';
import { classNameOf, instanceTitle, isBox, isInstance, isSource, portKey, shortClass, wiredPorts } from './instance';
import { choosePort, chosen, type PortSide } from './boxes';
import { labelOfRef } from './catalog-refs';
import { closeAll, watchInstances } from './live';
import { labelOf } from './forms';
import { contractKey, contractNamed, signature } from './contracts';
import { refName, resolveRef } from '@ddsr-flow/catalog';
import FlowCanvas from './components/FlowCanvas.vue';
import ContractView from './components/ContractView.vue';
import PalettePanel from './components/PalettePanel.vue';
import ModelsPanel from './components/ModelsPanel.vue';
import TagsAdmin from './components/TagsAdmin.vue';
import { TagStore } from './tag-store';
import ObjectEditor from './components/ObjectEditor.vue';
import LogPanel from './components/LogPanel.vue';
import { classChoices } from './trigger';
import { insertCodec, neededCodec } from './codec';
import { inputType } from './types';
import { EngineLog } from './engine-log';
import { oracleFromCatalog } from '@ddsr-flow/engine/validate';
import { RED_DEFS, type RedNodeDef } from './red';
import { LiveView, type LiveSelection } from './live-view';
import LivePanel from './components/LivePanel.vue';
import { mergeTypes } from './state-form';
import { loadPayloadModels, payloadMisses } from './models';
import { bundleView, editorBundles, editorRevision, modelDrop, panelsFor, type CenterView, type ModelSectionDef, type PanelDef } from './editor-bundles';
import { loadEditorBundles, syncEditorBundles, WORKSPACE_BUNDLES, type LoadResult } from './bundle-loader';
import BundleStore from './store/BundleStore.vue';
import { CODE_FIELD, OBJECT_EDITOR } from './sdk';
import { CodeField, TAG_PATHS, tagPaths } from './code-field';
import Icon from './components/Icon.vue';
import ContextMenu, { type MenuItem } from './components/ContextMenu.vue';
import { allNodes, copyNodes, fragmentText, parseFragment, pasteFragment, type Fragment } from './clipboard';
import { editKey, isTextField } from './keys';
import { nodeIcon } from './node-icons';
import { usePanels } from './panels';

const api = new Api();
/** The tags of the broker (Models view, Tags overlay). */
const tagStore = new TagStore(api);
/** The tag administration over the canvas. */
const tagAdmin = ref(false);
/** The store page of the bundles (docs/bundle-store.md §7), over the canvas. */
const bundleStore = ref(false);
const flows = ref<StoredFlow[]>([]);
const doc = shallowRef<FlowDocument | undefined>();
/** The name the model is stored under on the server (not the id of its definitions). */
const storedName = ref('');
const processIndex = ref(0);
const selected = shallowRef<EObject | undefined>();
/** The nodes selected together (Shift+click, frame); the inspector shows the first. */
const multi = shallowRef<EObject[]>([]);
// a selection from elsewhere (problems, inspector, palette drop) is a selection of one
watch(selected, (o) => { if (!o || !multi.value.includes(o)) multi.value = o && isA(o, 'FlowNode') ? [o] : []; });
const catalog = shallowRef<CatalogView | undefined>();
const contracts = shallowRef<CatalogModel | undefined>();
const contractsError = ref('');
/** The class diagram laid over the canvas (a contract, maybe seen from one instance), or nothing. */
const overlay = ref<{ key: string; title: string; highlight?: string; marks: Record<string, string> } | undefined>();
/** The left side: model sources and their classes, or the building blocks of the flow. */
const leftTab = ref<'models' | 'blocks'>('blocks');
/** The class diagram of a package or class from a model source (Atlas, upload), over the canvas. */
const classOverlay = shallowRef<{ title: string; model: CatalogModel; types: string[] } | undefined>();
const brokerUrl = computed(() => { void rev.value; return doc.value?.brokers()[0]?.url; });
const nodeTypes = shallowRef<Array<NodeType & Partial<RedNodeDef>>>([]);
/** Definitions of the Node-RED node types by type: the inspector's form, the canvas's colours. */
const redDefs = computed(() => new Map(nodeTypes.value.filter((t) => t.fields).map((t) => [t.type, t as RedNodeDef])));
provide(RED_DEFS, redDefs);
// panels of the bundles that show the generic form of an object (the binding panel: its broker)
provide(OBJECT_EDITOR, ObjectEditor);
// the expression field (CodeMirror) for the panels of the bundles; Tag selectors complete the paths of the tag tree
provide(CODE_FIELD, CodeField);
provide(TAG_PATHS, () => tagPaths(tagStore.tree.value));
const serverProblems = ref<Problem[]>([]);
const status = ref('');
const busy = ref(false);
const rev = computed(() => doc.value?.rev.value ?? 0);

const process = computed<Process | undefined>(() => { void rev.value; return doc.value?.processes()[processIndex.value]; });
// the flow's own building blocks; instances are not here: a class from "Modelle" becomes an instance box,
// the live list of its instance source shows the instances
// the core's entries and those of the bundles the server has (their editor contributions)
const items = computed(() => paletteItems(editorBundles.value, nodeTypes.value));
const deployed = computed(() => !!flows.value.find((f) => f.name === storedName.value)?.deployed);
/** The classes of the model sources (catalog data types, Atlas, uploads): the types a manual start may declare. */
const sourceModel = shallowRef<CatalogModel | undefined>();
const classes = computed(() => classChoices(contracts.value, sourceModel.value));
/** The engine runs the open model now: only then the button of a manual start works. */
const engineRunning = computed(() => {
  const f = flows.value.find((x) => x.name === storedName.value);
  return !!f?.deployed && (f.running ?? !!isEngineModel.value);
});
const triggerReason = computed(() => {
  const f = flows.value.find((x) => x.name === storedName.value);
  if (!f?.deployed) return 'Not deployed: first "Deploy", then trigger';
  if (f.running === false) return `Does not run in the engine${f.error ? `: ${f.error}` : ''}`;
  return undefined;
});
/** The manual start triggered last (flash on the canvas). */
const triggered = ref<{ id: string; at: number } | undefined>();
async function trigger(n: FlowNode) {
  if (!n.id) return;
  if (!engineRunning.value) { status.value = triggerReason.value ?? 'not deployed'; return; }
  try {
    const r = await api.trigger(storedName.value, n.id);
    if (r.token) {
      triggered.value = { id: n.id, at: Date.now() };
      status.value = `triggered: ${n.name || n.id} (${r.token})`;
    } else {
      status.value = `Trigger failed: ${r.error ?? `HTTP ${r.status}`}`;
      if (r.status === 404) await refresh();
    }
  } catch (err) { status.value = `Trigger failed: ${(err as Error).message}`; }
}
// the root elements of the flow model and the brokers of the binding model (.flowbind)
const roots = computed(() => {
  void rev.value;
  if (!doc.value) return [];
  return [...doc.value.defs.rootElements.toArray().filter((r) => kind(r as unknown as EObject) !== 'Process'), ...doc.value.brokers()] as unknown as EObject[];
});

// Live validation, debounced; the server's findings stay until the model changes again.
const problems = ref<Problem[]>([]);
let timer: ReturnType<typeof setTimeout> | undefined;
// the types of the broker's catalog: the engine's type checks and the loop warning run live, not only after saving
const oracle = computed(() => (contracts.value ? oracleFromCatalog(contracts.value) : undefined));
watch(rev, () => { serverProblems.value = []; });
// doc too: another model may open with the same rev (0) and no catalog
watch([doc, rev, oracle, editorRevision], () => {
  clearTimeout(timer);
  timer = setTimeout(() => { problems.value = doc.value?.problems(oracle.value) ?? []; }, 250);
}, { immediate: true });
const allProblems = computed(() => {
  const seen = new Set(problems.value.map((p) => `${p.element}|${p.message}`));
  return [...problems.value, ...serverProblems.value.filter((p) => !seen.has(`${p.element}|${p.message}`))];
});

async function refresh() {
  flows.value = await api.flows();
  nodeTypes.value = await api.palette().catch(() => []);
}
/** The broker the catalog was loaded from last (url and call base), so an edit of the binding loads it again. */
let catalogKey: string | undefined;
const brokerKey = computed(() => { void rev.value; const b = doc.value?.brokers()[0]; return b?.url ? `${b.url}|${b.callBase ?? ''}` : ''; });
async function loadCatalog(refresh = false) {
  const b = doc.value?.brokers()[0];
  catalogKey = brokerKey.value;
  if (!b?.url) { catalog.value = undefined; contracts.value = undefined; contractsError.value = 'The model has no broker.'; return; }
  contractsError.value = '';
  // "load catalog" by hand: ask the server again for the packages it did not have
  if (refresh) payloadMisses.clear();
  const forDoc = doc.value!;
  void api.catalogXmi(b.url, b.callBase || undefined, refresh).then(async (x) => {
    if (doc.value !== forDoc) return;
    forDoc.useCatalog(x);
    // the payload models of the catalog's classes (return types by nsURI) from the server; then the
    // types resolve: the views compute again (rev). No model: free names, as before.
    let flowXmi = '';
    try { flowXmi = forDoc.toXmi(); } catch { /* only the catalog */ }
    const loaded = await loadPayloadModels([x, flowXmi], (ns) => api.payloadModel(ns, b.url).catch(() => undefined));
    if (loaded.length && doc.value === forDoc) forDoc.rev.value++;
  }).catch((err) => { status.value = `Cannot read the catalog: ${(err as Error).message}`; });
  void api.contracts(b.url, b.callBase || undefined, refresh).then((m) => { contracts.value = m; })
    .catch((err) => { contracts.value = undefined; contractsError.value = `Cannot read the catalog: ${(err as Error).message}`; });
  try {
    catalog.value = await api.catalog(b.url, b.callBase || undefined);
    status.value = `Catalog: ${catalog.value.contracts.length} contracts, ${catalog.value.implementations.length} implementations`;
  } catch (err) {
    catalog.value = undefined;
    status.value = `Cannot read the catalog: ${(err as Error).message}`;
  }
}
// The broker URL of the binding changed (inspector "Bindung (.flowbind)", broker button): load its
// catalog again by itself, after a pause in typing; only a URL that parses.
const parsesAsUrl = (u: string) => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } };
let catalogTimer: ReturnType<typeof setTimeout> | undefined;
watch(brokerKey, (key) => {
  clearTimeout(catalogTimer);
  if (!doc.value || key === catalogKey) return;
  catalogTimer = setTimeout(() => {
    if (brokerKey.value !== key || key === catalogKey) return;
    if (key && !parsesAsUrl(key.split('|')[0])) return;
    status.value = 'Broker changed – loading the catalog again …';
    void loadCatalog();
  }, 800);
});
onBeforeUnmount(() => clearTimeout(catalogTimer));
function open(next: FlowDocument, name: string) {
  doc.value?.dispose();
  storedName.value = name;
  doc.value = next;
  processIndex.value = 0;
  selected.value = undefined;
  void loadCatalog();
  void loadFlowModels(next);
}
/**
 * The payload models the flow itself names (the class of a form, a page, a new node), also without a
 * broker: from the server (its local Ecore files). Then their classes resolve (fields, checks).
 */
async function loadFlowModels(forDoc: FlowDocument) {
  let xmi = '';
  try { xmi = forDoc.toXmi(); } catch { return; }
  const loaded = await loadPayloadModels([xmi], (ns) => api.payloadModel(ns).catch(() => undefined));
  if (loaded.length && doc.value === forDoc) forDoc.rev.value++;
}
async function openStored(name: string) {
  if (!name) return;
  try {
    const [xmi, flowdi, flowbind] = await Promise.all([api.load(name), api.loadDiagram(name), api.loadBinding(name)]);
    const opened = FlowDocument.parse(xmi, flowdi, name, flowbind);
    open(opened, name);
    status.value = opened.migrated ? `${name} opened (converted from the old format: positions, brokers, packages – save writes the new format)` : `${name} opened`;
  } catch (err) { status.value = (err as Error).message; }
}
function createNew() {
  const name = window.prompt('Name of the new flow (letters, digits, . _ -)', 'new-flow');
  if (!name) return;
  const created = FlowDocument.create(name);
  brokerOf(created); // the local broker in the binding model, so the catalog (classes) loads at once; edit it in the inspector
  open(created, name);
  status.value = `${name} created (not saved yet)`;
}
async function save(): Promise<boolean> {
  if (!doc.value) return false;
  // a save that would lose references into unknown elements: refused, the server file stays as it is
  if (doc.value.saveLock) { status.value = doc.value.saveLock; return false; }
  busy.value = true;
  try {
    // three documents: the flow model (deployed, no layout, no broker), the display model (.flowdi)
    // and the binding model (.flowbind, the brokers)
    const files = doc.value.toFiles(storedName.value);
    const { problems: found } = await api.save(storedName.value, files.xmi, files.flowdi, files.flowbind);
    serverProblems.value = found;
    await refresh();
    status.value = `saved${found.length ? ` – ${found.length} note(s)` : ''}`;
    return !found.some((p) => p.severity === 'error');
  } catch (err) {
    status.value = `Save failed: ${(err as Error).message}`;
    return false;
  } finally { busy.value = false; }
}
async function deploy() {
  if (!doc.value || !(await save())) return;
  busy.value = true;
  try {
    const r = await api.deploy(storedName.value);
    serverProblems.value = r.problems;
    status.value = r.nodes === undefined ? 'not deployed (error)' : r.engine ? 'deployed: engine' : `deployed: ${r.nodes} Node-RED nodes`;
    await refresh();
  } catch (err) { status.value = `Deploy failed: ${(err as Error).message}`; } finally { busy.value = false; }
}
async function undeploy() {
  if (!doc.value) return;
  await api.undeploy(storedName.value);
  await refresh();
  status.value = 'undeployed';
}

function onDrop({ key, container, x, y }: { key: string; container: FlowElementsContainer; x: number; y: number }) {
  if (!doc.value) return;
  if (key.startsWith(CLASS_KEY) && process.value) {
    if (!canDropClass()) { status.value = 'Instance boxes need the bundles instances and DDSR – the server does not have them'; return; }
    // a class from the view "Modelle": an instance box (all instances) fed by the DDSR source of the broker
    const d = doc.value, p = process.value as unknown as FlowElementsContainer;
    const { box } = d.change('Add instance box', () => dropClass(d, p, key.slice(CLASS_KEY.length), x, y));
    selected.value = box as unknown as EObject;
    return;
  }
  // an entry of a section of a bundle in the view "Modelle" (an ORM mapping: a DB box with its mapping node)
  const model = modelDrop(key);
  if (model && process.value) {
    const d = doc.value, p = process.value as unknown as FlowElementsContainer;
    try {
      const n = d.change(`Add ${model.entry}`, () => model.section.drop(d, p, model.entry, x, y));
      selected.value = n as unknown as EObject;
    } catch (err) { status.value = (err as Error).message; }
    return;
  }
  const item = items.value.find((i) => i.key === key);
  if (!item) return;
  const d = doc.value;
  const n = d.change(`Add ${item.label}`, () => place(container, item.create(d), x, y));
  selected.value = n as unknown as EObject;
}
/** A wire refused for want of a cast or a serializer: the editor offers to insert the node between the ends. */
const offer = shallowRef<{ what: 'cast' | 'serialize'; from: FlowNode; to: FlowNode; ports: Ports } | undefined>();
function onConnect({ from, to, ports }: { from: FlowNode; to: FlowNode; ports: Ports }) {
  if (!doc.value) return;
  const d = doc.value;
  const r = d.change('Connect', () => connect(d, from, to, ports));
  const what = typeof r === 'string' ? neededCodec(r) : undefined;
  offer.value = what ? { what, from, to, ports } : undefined;
  if (typeof r === 'string') status.value = r; else selected.value = r as unknown as EObject;
}
function acceptOffer() {
  const o = offer.value;
  offer.value = undefined;
  if (!o || !doc.value) return;
  const d = doc.value;
  const r = d.change(o.what === 'cast' ? 'Insert cast' : 'Insert serializer', () => insertCodec(d, o.from, o.to, o.ports, o.what, inputType(o.to, o.ports.targetElement), classes.value));
  if (typeof r === 'string') { status.value = r; return; }
  selected.value = r as unknown as EObject;
  status.value = o.what === 'cast' ? 'Cast inserted – check the target type in the inspector' : 'Serializer inserted (JSON)';
}
watch(rev, () => { if (offer.value && !doc.value?.all().includes(offer.value.to as unknown as EObject)) offer.value = undefined; });
/** Contracts the model refers to (name, version, operation), on an element or in its event definitions. */
interface ContractUse { name: string; version?: string; operation?: string }
function usesOf(o: EObject): ContractUse[] {
  const ref = (name: string) => { const f = o.eClass().getEStructuralFeature(name); return f ? refName(o.eGet(f) as EObject | undefined) : undefined; };
  const c = ref('contract'), op = ref('operation');
  const own = c ?? op ? [{ name: (c ?? op)!.contract, version: (c ?? op)!.version, operation: op?.operation }] : [];
  const defs = (o as unknown as { eventDefinitions?: { toArray(): EObject[] } }).eventDefinitions?.toArray() ?? [];
  return [...own, ...defs.flatMap(usesOf)];
}
/** The contract (and operation) of the selected element, as the catalog states it. */
const selectedContract = computed(() => {
  void rev.value;
  const m = contracts.value;
  if (!selected.value) return [];
  return usesOf(selected.value).map((u) => {
    const c = m ? contractNamed(m, u.name, u.version) : undefined;
    const op = c?.operations.find((o) => o.name === u.operation);
    return { use: u, contract: c, key: c && m ? contractKey(m, c) : undefined, op };
  });
});
/** A wire at an instance: from which output to which input, readable. */
const wireEnds = computed(() => {
  void rev.value;
  const f = selected.value as unknown as SequenceFlow | undefined;
  if (!f || kind(selected.value) !== 'SequenceFlow' || (!f.sourceElement && !f.targetElement)) return undefined;
  const end = (n: FlowNode | undefined, op: EObject | undefined, feature?: EObject) => {
    const name = (n as unknown as { name?: string; id?: string } | undefined);
    const who = isInstance(n) ? instanceTitle(n!) : name?.name || name?.id || '?';
    if (!op) return who;
    // a port of the model itself (a DB box): the class of the box and the operation
    const own = op as unknown as { operation?: { getName?(): string } | string };
    const entity = (n as unknown as { entity?: string } | undefined)?.entity;
    if (kind(op) === 'DbPort') return `${who} · ${entity ?? '?'}.${typeof own.operation === 'string' ? own.operation : own.operation?.getName?.() ?? 'CREATE'}`;
    const attr = feature ? portKey(op, feature).split('/')[1] : undefined;
    return `${who} · ${labelOfRef(resolveRef(f as unknown as EObject, op))}${attr ? ` → .${attr}` : ''}`;
  };
  return { from: end(f.sourceRef, f.sourceElement, f.sourceFeature), to: end(f.targetRef, f.targetElement) };
});

/** The view of a bundle in the center (the mapping view, the ports of a DB box); Esc closes it. */
const centerView = shallowRef<(CenterView & { node?: FlowNode }) | undefined>();
// another model, or the node is gone: the view closes
watch(doc, () => { centerView.value = undefined; });
watch(rev, () => { if (centerView.value?.node && !(centerView.value.node as unknown as EObject).eContainer()) centerView.value = undefined; });
const centerComponents = new Map<CenterView['component'], Component>();
const centerComponent = (v: CenterView): Component => {
  let c = centerComponents.get(v.component);
  if (!c) { c = defineAsyncComponent(v.component as never); centerComponents.set(v.component, c); }
  return c;
};
/** Shows the view of a bundle for a node, if a bundle has one; true when it does. */
function showBundleView(event: 'open' | 'ports', n: FlowNode): boolean {
  const v = bundleView(event, n);
  if (!v) return false;
  overlay.value = undefined; classOverlay.value = undefined; portsBox.value = undefined; tagAdmin.value = false; bundleStore.value = false;
  selected.value = n as unknown as EObject;
  centerView.value = { ...v, node: n };
  return true;
}
/** A double click on an entry of a section of a bundle in the view "Modelle": its view (without a node). */
function openModel({ section, key }: { section: ModelSectionDef; key: string }) {
  const v = section.open?.(key);
  if (!v) return;
  overlay.value = undefined; classOverlay.value = undefined; portsBox.value = undefined; tagAdmin.value = false; bundleStore.value = false;
  centerView.value = { ...v };
}
/** A double click on a node: the view of its bundle, else (an instance) the class diagram of its contract. */
function openNode(n: FlowNode) {
  if (showBundleView('open', n)) return;
  openInstance(n);
}

/** Opens the class diagram of an instance's contract, its wired operations marked (ein: called, aus: values flow on). */
function openInstance(n: FlowNode) {
  const u = usesOf(n as unknown as EObject)[0];
  const m = contracts.value;
  const c = u && m ? contractNamed(m, u.name, u.version) : undefined;
  if (!c || !m) { status.value = 'The contract of the instance is not in the catalog – "Load catalog"'; return; }
  const key = contractKey(m, c);
  const w = wiredPorts(n);
  const out: Record<string, string> = {};
  const add = (port: string, mark: string) => {
    const op = port.slice(3).split('/')[0];
    const k = `${key}|${op}`;
    out[k] = out[k] && out[k] !== mark ? 'in · out' : mark;
  };
  for (const port of w.in) add(port, 'in');
  for (const port of w.out) add(port, 'out');
  portsBox.value = undefined;
  overlay.value = { key, title: `${instanceTitle(n)} – contract ${c.name}${c.version ? ` ${c.version}` : ''}`, marks: out };
}
function showContract(key: string | undefined, operation?: string) {
  const m = contracts.value;
  const c = key && m ? m.contracts[Number(key.split(':')[1])] : undefined;
  if (!key || !c) return;
  overlay.value = { key, title: `Contract ${c.name}${c.version ? ` ${c.version}` : ''}`, highlight: operation ? `${key}|${operation}` : undefined, marks: {} };
}
/** ⓘ at a contract in the palette. */
function showContractNamed(name: string) {
  const m = contracts.value;
  const c = m ? contractNamed(m, name) : undefined;
  if (c && m) showContract(contractKey(m, c)); else status.value = `Contract ${name} is not in the catalog`;
}

/** The box whose ports are chosen in the class diagram over the canvas (⚙ in its head). */
const portsBox = shallowRef<FlowNode | undefined>();
const portsView = computed(() => {
  void rev.value;
  const box = portsBox.value;
  const m = contracts.value;
  if (!box || !m) return undefined;
  const r = refName(classRefOf(box));
  const c = r ? contractNamed(m, r.contract, r.version) : undefined;
  if (!c) return undefined;
  return {
    key: contractKey(m, c), title: `${shortClass(box) ?? '?'}${box.name && box.name !== shortClass(box) ? ` · ${box.name}` : ''} – select ports (${c.name}${c.version ? ` ${c.version}` : ''})`,
    ports: { inputs: [...chosen(box, 'inputs')], outputs: [...chosen(box, 'outputs')] },
  };
});
const classRefOf = (box: FlowNode) => (box as unknown as { classifier?: EObject }).classifier;
function openPorts(box: FlowNode) {
  if (showBundleView('ports', box)) return;
  const m = contracts.value;
  if (!m) { status.value = 'The class diagram needs the catalog of the broker – "Load catalog"'; return; }
  const name = classNameOf(box);
  if (!name || !contractNamed(m, name)) { status.value = `Class ${name ?? '?'} is not in the catalog of the broker`; return; }
  overlay.value = undefined;
  classOverlay.value = undefined;
  selected.value = box as unknown as EObject;
  portsBox.value = box;
}
/** A checkbox in the class diagram: choose or drop a port at once; a port with wires is dropped only after asking. */
function onPort({ operation, side, on }: { operation: string; side: PortSide; on: boolean }) {
  const box = portsBox.value;
  if (!box) return;
  const what = side === 'inputs' ? 'input' : 'output';
  const r = choosePort(box, side, operation, on);
  if (r === true) { status.value = `${what} ${operation} ${on ? 'selected' : 'deselected'}`; return; }
  if (typeof r === 'string') { status.value = r; return; }
  const n = r.wires.length;
  if (!window.confirm(`${n === 1 ? 'One wire is' : `${n} wires are`} connected to the ${what} "${operation}". Remove ${n === 1 ? 'it' : 'them'} and deselect the ${what}?`)) {
    status.value = `${what} ${operation} stays: ${n === 1 ? 'one wire is' : `${n} wires are`} connected to it`;
    return;
  }
  choosePort(box, side, operation, false, true);
  status.value = `${what} ${operation} deselected, ${n === 1 ? 'one wire' : `${n} wires`} removed`;
}

function addProcess() {
  if (!doc.value) return;
  const f = doc.value.defs;
  const p = (FlowDocument.create('x').processes()[0]);
  p.id = doc.value.newId('process');
  p.name = p.id;
  f.rootElements.add(p);
  processIndex.value = doc.value.processes().length - 1;
}
function selectProblem(p: Problem) {
  const o = doc.value?.byId(p.element);
  if (!o) return;
  selected.value = o;
  const procs = doc.value!.processes();
  let c: EObject | null = o;
  while (c && kind(c) !== 'Process') c = c.eContainer();
  const i = procs.indexOf(c as unknown as Process);
  if (i >= 0) processIndex.value = i;
}
// --- copy, paste, duplicate, delete, undo (clipboard.ts, keys.ts, FlowDocument.undo) ----------------
const canvasRef = ref<{ pointer(): { x: number; y: number } | undefined; center(): { x: number; y: number } } | undefined>();
/** The last copy of this tab (when the system clipboard cannot be read). */
let clip: Fragment | undefined;
/** Pastes of the same copy at an offset: each one further down and right. */
let pasteCount = 0;
/** The nodes the edit actions take: the selected ones, else the selected node. */
function selectionNodes(): FlowNode[] {
  const list = multi.value.length ? multi.value : selected.value ? [selected.value] : [];
  const all = new Set(doc.value?.all() ?? []);
  return list.filter((o) => isA(o, 'FlowNode') && all.has(o)) as unknown as FlowNode[];
}
const plural = (n: number) => (n === 1 ? '1 node' : `${n} nodes`);
/** Copies the selection into the clipboard of the tab; returns the text for the system clipboard. */
function copySelection(): string | undefined {
  if (!doc.value) return undefined;
  const r = copyNodes(doc.value, selectionNodes());
  if (typeof r === 'string') { status.value = r; return undefined; }
  clip = r;
  pasteCount = 0;
  status.value = `${plural(r.nodes)} copied`;
  return fragmentText(r);
}
/** Copy from a button or the menu: also into the system clipboard, when the browser lets us. */
async function copyToSystem() {
  const text = copySelection();
  if (text) await navigator.clipboard?.writeText(text).catch(() => undefined);
}
function selectNodes(nodes: FlowNode[]) {
  multi.value = nodes as unknown as EObject[];
  selected.value = nodes[0] as unknown as EObject | undefined;
}
/** Pastes a copy: at a point (the mouse, the menu), else at an offset from where it was copied. */
function pasteFrom(f: Fragment | undefined, at?: { x: number; y: number }) {
  const d = doc.value, p = process.value as unknown as FlowElementsContainer | undefined;
  if (!d || !p) return;
  if (!f) { status.value = 'Nothing to paste: copy nodes first (Ctrl+C)'; return; }
  if (f !== clip) { clip = f; pasteCount = 0; }
  pasteCount++;
  const r = d.change('Paste', () => pasteFragment(d, at ? containerAt(p, at.x, at.y) : p, f, at ?? { dx: 30 * pasteCount, dy: 30 * pasteCount }));
  if (typeof r === 'string') { status.value = r; return; }
  selectNodes(r);
  status.value = `${plural(r.length)} pasted`;
}
/** Paste from a button or the menu: the system clipboard when it has a copy, else the copy of the tab. */
async function pasteFromSystem(at?: { x: number; y: number }) {
  const text = await navigator.clipboard?.readText?.().catch(() => undefined);
  pasteFrom(parseFragment(text) ?? clip, at);
}
function duplicate() {
  const d = doc.value, p = process.value as unknown as FlowElementsContainer | undefined;
  if (!d || !p) return;
  const f = copyNodes(d, selectionNodes());
  if (typeof f === 'string') { status.value = f; return; }
  const r = d.change('Duplicate', () => pasteFragment(d, p, f, { dx: 30, dy: 30 }));
  if (typeof r === 'string') { status.value = r; return; }
  selectNodes(r);
  status.value = `${plural(r.length)} duplicated`;
}
function deleteSelection() {
  const d = doc.value;
  if (!d) return;
  const nodes = selectionNodes();
  const list = nodes.length ? nodes as unknown as EObject[] : selected.value && isA(selected.value, 'FlowElement') ? [selected.value] : [];
  if (!list.length) return;
  d.change(list.length > 1 ? `Delete ${plural(list.length)}` : 'Delete', () => { for (const o of list) if (o.eContainer()) remove(o); });
  selected.value = undefined;
  status.value = list.length > 1 ? `${plural(list.length)} deleted` : 'deleted';
}
function selectAll() {
  const p = process.value as unknown as FlowElementsContainer | undefined;
  if (p) selectNodes(allNodes(p));
}
function undo() {
  const label = doc.value?.undo();
  status.value = label ? `Undo: ${label}` : 'Nothing to undo';
  pruneSelection();
}
function redo() {
  const label = doc.value?.redo();
  status.value = label ? `Redo: ${label}` : 'Nothing to redo';
  pruneSelection();
}
/** After undo: the selection keeps only what is still in the model. */
function pruneSelection() {
  const all = new Set(doc.value?.all() ?? []);
  multi.value = multi.value.filter((o) => all.has(o));
  if (selected.value && !all.has(selected.value) && isA(selected.value, 'FlowElement')) selected.value = multi.value[0];
}
function onToggle(n: FlowNode) {
  const o = n as unknown as EObject;
  const list = multi.value.includes(o) ? multi.value.filter((x) => x !== o) : [...multi.value, o];
  multi.value = list;
  selected.value = list.includes(o) ? o : list[0];
}

/** Ctrl+C and Ctrl+X: the browser's copy event, so the copy also goes into the system clipboard. */
function onCopy(e: ClipboardEvent, cut = false) {
  if (isTextField(document.activeElement as HTMLElement | null) || !doc.value) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return; // selected text (log, inspector): the browser copies it
  if (!selectionNodes().length) return;
  const text = copySelection();
  if (!text) return;
  e.clipboardData?.setData('text/plain', text);
  e.preventDefault();
  if (cut) deleteSelection();
}
/** Ctrl+V: the browser's paste event; at the mouse when it is over the canvas. */
let pasteHandled = false;
function onPaste(e: ClipboardEvent) {
  if (isTextField(document.activeElement as HTMLElement | null) || !doc.value) return;
  const f = parseFragment(e.clipboardData?.getData('text/plain'));
  pasteHandled = true;
  if (!f && !clip) return;
  e.preventDefault();
  pasteFrom(f ?? clip, canvasRef.value?.pointer());
}

function onKey(e: KeyboardEvent) {
  const action = editKey(e, e.target as HTMLElement | null);
  if (!action) return;
  switch (action) {
    case 'save': e.preventDefault(); void save(); return;
    case 'escape':
      menu.value = undefined;
      overlay.value = undefined; classOverlay.value = undefined; portsBox.value = undefined; tagAdmin.value = false; bundleStore.value = false;
      centerView.value = undefined;
      return;
    // copy, cut and paste come as the browser's events (onCopy, onPaste); a paste without one: the tab's copy
    case 'copy': case 'cut': return;
    case 'paste':
      pasteHandled = false;
      setTimeout(() => { if (!pasteHandled) pasteFrom(clip, canvasRef.value?.pointer()); }, 60);
      return;
  }
  if (!doc.value) return;
  e.preventDefault();
  if (action === 'delete') deleteSelection();
  else if (action === 'duplicate') duplicate();
  else if (action === 'select-all') selectAll();
  else if (action === 'undo') undo();
  else if (action === 'redo') redo();
}
const onCut = (e: ClipboardEvent) => onCopy(e, true);

// --- the context menu of the canvas -------------------------------------------------------------
const menu = shallowRef<{ x: number; y: number; items: MenuItem[] } | undefined>();
function onMenu(m: { clientX: number; clientY: number; x: number; y: number; node?: FlowNode }) {
  if (m.node && !multi.value.includes(m.node as unknown as EObject)) selected.value = m.node as unknown as EObject;
  const n = m.node ? selectionNodes().length : 0;
  const at = { x: m.x, y: m.y };
  const items: MenuItem[] = m.node ? [
    { label: n > 1 ? `Copy ${n} nodes` : 'Copy', icon: 'content_copy', keys: 'Ctrl+C', run: () => void copyToSystem() },
    { label: 'Duplicate', icon: 'control_point_duplicate', keys: 'Ctrl+D', run: duplicate },
    { label: 'Paste here', icon: 'content_paste', keys: 'Ctrl+V', run: () => void pasteFromSystem(at) },
    { label: n > 1 ? `Delete ${n} nodes` : 'Delete', icon: 'delete', keys: 'Del', danger: true, run: deleteSelection },
  ] : [
    { label: 'Paste here', icon: 'content_paste', keys: 'Ctrl+V', run: () => void pasteFromSystem(at) },
    { label: 'Select all', icon: 'select_all', keys: 'Ctrl+A', run: selectAll },
    { label: 'Undo', icon: 'undo', keys: 'Ctrl+Z', disabled: !doc.value?.canUndo, run: undo },
    { label: 'Redo', icon: 'redo', keys: 'Ctrl+Shift+Z', disabled: !doc.value?.canRedo, run: redo },
  ];
  menu.value = { x: m.clientX, y: m.clientY, items };
}

// --- panels: open or closed, their widths (panels.ts), and the theme ----------------------------
const { left, right, startResize, theme, toggleTheme } = usePanels();
const gridStyle = computed(() => ({
  gridTemplateColumns: `${left.open ? `${left.width}px` : '36px'} minmax(0, 1fr) ${right.open ? `${right.width}px` : '36px'}`,
}));
/** The icon of the selected element in the head of the inspector. */
const selectedIcon = computed(() => (selected.value && isA(selected.value, 'FlowNode') ? nodeIcon(selected.value as unknown as FlowNode) : undefined));

/** How the editor parts of the bundles came (TSM or plain) and which did not. */
const bundleInfo = ref('');
/** The editor parts of the bundles the server has (GET /api/bundles): TSM, or plain (?bundles=plain, a plain server). */
async function loadBundles() {
  const server = await api.bundles().catch(() => undefined);
  const asked = new URLSearchParams(location.search).get('bundles');
  const mode = asked === 'plain' || server?.mode === 'plain' ? 'plain' : 'tsm';
  const r = await loadEditorBundles(server?.bundles ?? WORKSPACE_BUNDLES, mode, server?.shared);
  showBundles(r, server);
}

/** The text of the bundles in the toolbar, and a status for those that did not load. */
function showBundles(r: LoadResult, server: Awaited<ReturnType<typeof api.bundles>> | undefined) {
  bundleInfo.value = `Bundles (${r.mode}): ${r.loaded.map((b) => b.replace('@ddsr-flow/engine-', '')).join(', ') || '–'}`;
  if (r.reason) console.warn(`editor bundles without TSM (${r.reason})`);
  // the server says which bundles it left out (a bundle they need is missing), the loader which editor parts did not load
  const failed = [...(server?.skipped ?? []).map((s) => s.reason), ...r.failed.map((f) => `${f.id} (${f.reason})`)];
  if (server?.skipped?.length) bundleInfo.value += ` · not loaded: ${server.skipped.map((s) => s.id.replace('@ddsr-flow/engine-', '')).join(', ')}`;
  if (failed.length) status.value = `Bundle not loaded: ${failed.join(', ')}`;
}

/** The store changed the bundles of the server: load the new editor parts, drop those that went (no reload). */
async function bundlesChanged() {
  const server = await api.bundles().catch(() => undefined);
  if (!server) return;
  showBundles(await syncEditorBundles(server.bundles, server.shared), server);
  // a model open with elements of a bundle that came: they are placeholders until it is opened again
  status.value = 'Bundles changed. Open the flow again to show elements of a new bundle.';
}

onMounted(async () => {
  window.addEventListener('keydown', onKey);
  document.addEventListener('copy', onCopy);
  document.addEventListener('cut', onCut);
  document.addEventListener('paste', onPaste);
  await Promise.all([loadBundles(), api.brokerDefaults().then(setBrokerDefaults).catch(() => undefined)]);
  await refresh().catch((err) => { status.value = `Cannot reach the server: ${(err as Error).message}`; });
  const first = new URLSearchParams(location.search).get('flow') ?? flows.value[0]?.name;
  if (first) await openStored(first);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  document.removeEventListener('copy', onCopy);
  document.removeEventListener('cut', onCut);
  document.removeEventListener('paste', onPaste);
  closeAll();
});

// The engine's view of the open model (GET /api/engine/events, live): the active instances per box
// and the entries of its log nodes. One stream while an engine model is open.
const isEngineModel = computed(() => { void rev.value; return !!doc.value?.usesEngine(); });
/** The ▶ of an inject node, when the engine runs the model: Node-RED makes its message. */
const triggerRed = computed(() => (engineRunning.value ? async (n: FlowNode) => {
  const r = await api.injectRed(storedName.value, n.id ?? '');
  status.value = r.ok ? `${n.name || n.id} triggered` : `Trigger failed: ${r.error ?? ''}`;
  if (!r.ok) throw new Error(r.error);
} : undefined));
const engineLog = shallowRef<EngineLog | undefined>();
const activity = computed(() => (deployed.value ? engineLog.value?.activity.value : undefined));
const known = computed(() => (deployed.value ? engineLog.value?.known.value : undefined));
/** The log panel at the bottom of the canvas. */
const showLog = ref(false);
watch([isEngineModel, storedName], ([engine, name]) => {
  if (engineLog.value && engine && engineLog.value.deployment === name) return;
  engineLog.value?.close();
  engineLog.value = engine && name ? new EngineLog(name) : undefined;
}, { immediate: true });
onBeforeUnmount(() => engineLog.value?.close());
/** A click on a log entry: select its log node (in its process). */
function selectElement(id: string) {
  selectProblem({ element: id, severity: 'warning', message: '' });
}

/** The selector badge of a box: select the box, then focus its selector field. */
const selectorFocus = ref(0);
async function focusSelector(box: FlowNode) {
  selected.value = box as unknown as EObject;
  await nextTick();
  selectorFocus.value++;
}

// The live view of the open model while the engine runs it (docs/live-view.md): tokens and
// instance chips on the canvas, the instance or token panel on the right.
const liveView = shallowRef<LiveView | undefined>();
const liveSel = ref<LiveSelection | undefined>();
watch([engineRunning, isEngineModel, storedName], ([running, engine, name]) => {
  const on = running && engine && !!name;
  if (on && liveView.value?.deployment === name) return;
  liveView.value?.close();
  liveView.value = on ? new LiveView(name) : undefined;
  liveSel.value = undefined;
}, { immediate: true });
onBeforeUnmount(() => liveView.value?.close());
/** The instance the live view highlights: the chosen one, or the origin of the chosen token. */
const liveFocus = computed(() => {
  const s = liveSel.value;
  if (!s) return undefined;
  return s.kind === 'instance' ? s.id : liveView.value?.state.value.tokens[s.id]?.instance;
});
// The panels of the inspector: those of the core and of the bundles whose class fits the selection
// (editor-bundles.ts panelsFor). Each panel gets all of these props and takes what it declares.
const panelComponents = new Map<PanelDef, Component>();
const componentOf = (def: PanelDef): Component => {
  let c = panelComponents.get(def);
  if (!c) { c = defineAsyncComponent(def.load as never); panelComponents.set(def, c); }
  return c;
};
const selectedUnknown = computed(() => { void rev.value; return doc.value?.unknownOf(selected.value); });
const selectedPanels = computed(() => {
  void rev.value;
  void editorBundles.value;
  return selectedUnknown.value ? [] : panelsFor(selected.value).map((p) => ({ id: p.id, component: componentOf(p.def) }));
});
const panelProps = computed(() => {
  const o = selected.value as unknown as FlowNode;
  return {
    node: o, obj: o, owner: o, doc: doc.value, rev: rev.value, api, activity: activity.value, active: activity.value?.[o?.id ?? ''], known: known.value?.[o?.id ?? ''],
    focus: selectorFocus.value, classes: classes.value, running: engineRunning.value, reason: triggerReason.value,
    // the name the model is stored and deployed under (the link of a form or page panel)
    deployment: storedName.value,
  };
});

const elementById = (id: string | undefined) => (id && doc.value ? doc.value.all().find((o) => (o as unknown as { id?: string }).id === id) : undefined);
function liveName(id: string | undefined): string {
  const o = elementById(id) as unknown as { name?: string; id?: string } | undefined;
  return o?.name || id || '?';
}
/** The name of a model element by id, if it has one (the log panel: events that carry only the id). */
const modelName = (id: string) => (elementById(id) as unknown as { name?: string } | undefined)?.name || undefined;
const liveClass = (box: string) => { const o = elementById(box); return o && isBox(o) ? shortClass(o as unknown as FlowNode) : undefined; };
/** The contract of a box and the types known here (catalog of the broker, model sources): the state of an instance as a form. */
const knownTypes = computed(() => mergeTypes(contracts.value?.types, sourceModel.value?.types));
function liveTypes(box: string) {
  const o = elementById(box);
  const name = o && isBox(o) ? classNameOf(o as unknown as FlowNode) : undefined;
  const m = contracts.value;
  return { contract: name && m ? contractNamed(m, name) : undefined, types: knownTypes.value };
}
function liveElement(id: string) {
  liveSel.value = undefined;
  selectElement(id);
}

// The live state of every instance of the open model (one stream each; follows adds, removes and edits).
watch(() => {
  void rev.value;
  return doc.value ? doc.value.all().filter((o) => isInstance(o)) as unknown as FlowNode[] : [];
}, (nodes) => watchInstances(nodes), { immediate: true });
</script>

<template>
  <div class="app" :style="gridStyle">
    <header class="toolbar">
      <strong class="brand"><Icon name="deployed_code" :size="20" />ddsr-flow</strong>
      <div class="tool-group" role="group" aria-label="Flow">
        <label class="flow-select" title="Open a stored flow">
          <Icon name="folder_open" />
          <select :value="storedName" aria-label="Open flow" @change="openStored(($event.target as HTMLSelectElement).value)">
            <option value="" disabled>Open flow …</option>
            <option v-for="f in flows" :key="f.name" :value="f.name">{{ f.name }}{{ f.deployed ? ' ●' : '' }}</option>
          </select>
        </label>
        <button title="Create a new flow" @click="createNew"><Icon name="note_add" />New</button>
        <button :disabled="!doc || busy" :class="{ locked: !!doc?.saveLock }" :title="doc?.saveLock ?? 'Save the flow (Ctrl+S)'" @click="save"><Icon name="save" />{{ doc?.saveLock ? 'Save locked' : 'Save' }}</button>
      </div>
      <div class="tool-group" role="group" aria-label="Run">
        <button :disabled="!doc || busy" class="primary" title="Save, then deploy the flow" @click="deploy"><Icon name="rocket_launch" />Deploy</button>
        <button :disabled="!doc || busy || !deployed" title="Stop the deployed flow" @click="undeploy"><Icon name="cloud_off" />Undeploy</button>
      </div>
      <div class="tool-group" role="group" aria-label="Edit">
        <button class="icon-button" :disabled="!doc?.canUndo" :title="doc?.undoLabel ? `Undo: ${doc.undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)'" aria-label="Undo" @click="undo"><Icon name="undo" /></button>
        <button class="icon-button" :disabled="!doc?.canRedo" :title="doc?.redoLabel ? `Redo: ${doc.redoLabel} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)'" aria-label="Redo" @click="redo"><Icon name="redo" /></button>
        <button class="icon-button" :disabled="!doc || !multi.length" title="Copy the selected nodes (Ctrl+C)" aria-label="Copy" @click="copyToSystem"><Icon name="content_copy" /></button>
        <button class="icon-button" :disabled="!doc" title="Paste (Ctrl+V)" aria-label="Paste" @click="pasteFromSystem()"><Icon name="content_paste" /></button>
        <button class="icon-button" :disabled="!doc || !multi.length" title="Duplicate the selected nodes (Ctrl+D)" aria-label="Duplicate" @click="duplicate"><Icon name="control_point_duplicate" /></button>
      </div>
      <div class="tool-group" role="group" aria-label="Views">
        <button :disabled="!doc" title="Load the catalog of the broker again" @click="loadCatalog(true)"><Icon name="sync" />Load catalog</button>
        <button :class="{ active: showLog }" title="Show the log entries of the engine (log nodes) below" @click="showLog = !showLog"><Icon name="receipt_long" />Log<span v-if="engineLog?.entries.value.length" class="log-count">{{ engineLog.entries.value.length }}</span></button>
      </div>
      <span v-if="doc" class="state" :class="{ on: deployed }">{{ deployed ? (isEngineModel ? 'running (engine)' : 'running') : 'not deployed' }}</span>
      <button v-if="offer" class="primary offer" :title="'Put the node between the two ends and wire it'" @click="acceptOffer">{{ offer.what === 'cast' ? 'Insert cast' : 'Insert serializer' }}</button>
      <span class="status" role="status" :title="status">{{ status }}</span>
      <button class="bundles" :class="{ active: bundleStore }" :title="`${bundleInfo}\nOpen the bundle store`" @click="bundleStore = !bundleStore"><Icon name="extension" />{{ editorBundles.length }} Bundles</button>
      <button class="icon-button" :title="theme === 'dark' ? 'Light theme' : 'Dark theme'" :aria-label="theme === 'dark' ? 'Light theme' : 'Dark theme'" @click="toggleTheme">
        <Icon :name="theme === 'dark' ? 'light_mode' : 'dark_mode'" />
      </button>
    </header>

    <div class="left" :class="{ closed: !left.open }">
      <template v-if="left.open">
        <nav class="panel-head left-tabs">
          <button :class="{ active: leftTab === 'models' }" @click="leftTab = 'models'"><Icon name="category" />Models</button>
          <button :class="{ active: leftTab === 'blocks' }" @click="leftTab = 'blocks'"><Icon name="widgets" />Blocks</button>
          <button class="icon-button collapse" title="Close the panel" aria-label="Close the left panel" @click="left.open = false"><Icon name="left_panel_close" /></button>
        </nav>
        <ModelsPanel v-show="leftTab === 'models'" :contracts="contracts" :contracts-error="contractsError" :broker-url="brokerUrl"
                     :tags="tagStore" :active="leftTab === 'models'" @tag-admin="overlay = undefined; classOverlay = undefined; tagAdmin = true"
                     @contract="classOverlay = undefined; tagAdmin = false; showContractNamed($event)" @classes="overlay = undefined; classOverlay = $event" @loaded="sourceModel = $event" @open-model="openModel" />
        <PalettePanel v-show="leftTab === 'blocks'" :items="items" @info="showContractNamed" />
        <div class="splitter right-edge" title="Drag to resize" @mousedown.prevent="startResize('left', $event)" />
      </template>
      <div v-else class="rail">
        <button class="icon-button" title="Open the panel (models and blocks)" aria-label="Open the left panel" @click="left.open = true"><Icon name="left_panel_open" /></button>
        <button class="icon-button" title="Models" aria-label="Models" @click="left.open = true; leftTab = 'models'"><Icon name="category" /></button>
        <button class="icon-button" title="Blocks" aria-label="Blocks" @click="left.open = true; leftTab = 'blocks'"><Icon name="widgets" /></button>
      </div>
    </div>

    <main class="center">
      <nav v-if="doc" class="tabs">
        <button v-for="(p, i) in doc.processes()" :key="p.id" :class="{ active: i === processIndex }" @click="processIndex = i">{{ p.name || p.id }}</button>
        <button class="icon-button" title="Add process" aria-label="Add process" @click="addProcess"><Icon name="add" /></button>
        <span v-if="multi.length > 1" class="selection-count">{{ multi.length }} nodes selected</span>
      </nav>
      <FlowCanvas v-if="doc && process" ref="canvasRef" :doc="doc" :process="process" :rev="rev" :selected="selected" :selection="multi" :problems="allProblems"
                  :activity="activity" :triggerable="engineRunning" :trigger-reason="triggerReason" :triggered="triggered" :inject-red="triggerRed"
                  :live-view="liveView" :live-selection="liveSel" :live-focus="liveFocus" @live="liveSel = $event"
                  @selector="focusSelector" @ports="openPorts" @trigger="trigger"
                  @select="selected = $event" @select-many="selectNodes" @toggle="onToggle" @menu="onMenu"
                  @drop="onDrop" @connect="onConnect" @open="openNode" />
      <p v-else class="empty">No flow is open. "New" creates one.</p>
      <LogPanel v-if="showLog" :log="engineLog" :deployed="deployed" :name-of="modelName" @select="selectElement" @close="showLog = false" />
      <!-- the class diagram as detail, over the canvas (Esc closes it) -->
      <div v-if="overlay" class="overlay">
        <div class="overlay-head">
          <b>{{ overlay.title }}</b>
          <button @click="overlay = undefined"><Icon name="close" />Close (Esc)</button>
        </div>
        <ContractView compact :model="contracts" :error="contractsError" :initial="[overlay.key]" :highlight="overlay.highlight" :marks="overlay.marks"
                      @refresh="loadCatalog(true)" />
      </div>
      <!-- the ports of a box: the class diagram of its class, a checkbox per operation (⚙ in the head of the box) -->
      <div v-if="portsBox && portsView" class="overlay">
        <div class="overlay-head">
          <b>{{ portsView.title }}</b>
          <span class="overlay-hint">Inputs on the left of the box (calls), outputs on the right (results, pushed values); applies immediately</span>
          <button @click="portsBox = undefined"><Icon name="close" />Close (Esc)</button>
        </div>
        <ContractView compact :model="contracts" :error="contractsError" :initial="[portsView.key]" :ports="portsView.ports"
                      @refresh="loadCatalog(true)" @port="onPort" />
      </div>
      <!-- the view of a bundle for a node: the mapping view of an ORM mapping, the ports of a DB box (Esc closes it) -->
      <div v-if="centerView" class="overlay">
        <div class="overlay-head">
          <b>{{ centerView.title }}</b>
          <span v-if="centerView.hint" class="overlay-hint">{{ centerView.hint }}</span>
          <button @click="centerView = undefined"><Icon name="close" />Close (Esc)</button>
        </div>
        <component :is="centerComponent(centerView)" v-bind="centerView.props ?? {}" :node="centerView.node" :doc="doc" :rev="rev"
                   @close="centerView = undefined" @select="(n: FlowNode) => (selected = n as unknown as EObject)" />
      </div>
      <!-- the tag administration of the broker: tree and requests (Esc closes it) -->
      <div v-if="tagAdmin" class="overlay">
        <div class="overlay-head">
          <b><Icon name="sell" /> Tags <small v-if="tagStore.url.value">{{ tagStore.url.value.replace(/^https?:\/\//, '') }}</small></b>
          <span class="overlay-hint">Changes go to the broker at once</span>
          <button @click="tagAdmin = false"><Icon name="close" />Close (Esc)</button>
        </div>
        <TagsAdmin :tags="tagStore" />
      </div>
      <!-- the bundle store: repositories, available and installed bundles (Esc closes it) -->
      <div v-if="bundleStore" class="overlay">
        <div class="overlay-head">
          <b><Icon name="extension" /> Bundles</b>
          <span class="overlay-hint">Install, update, stop and remove engine bundles of the server from signed repositories</span>
          <button @click="bundleStore = false"><Icon name="close" />Close (Esc)</button>
        </div>
        <BundleStore @changed="bundlesChanged" />
      </div>
      <div v-if="classOverlay" class="overlay">
        <div class="overlay-head">
          <b>{{ classOverlay.title }}</b>
          <button @click="classOverlay = undefined"><Icon name="close" />Close (Esc)</button>
        </div>
        <ContractView compact :model="classOverlay.model" :initial="[]" :initial-types="classOverlay.types" />
      </div>
    </main>

    <aside class="inspector" :class="{ closed: !right.open }">
      <template v-if="right.open">
        <div class="splitter left-edge" title="Drag to resize" @mousedown.prevent="startResize('right', $event)" />
        <div class="panel-head">
          <span class="panel-title"><Icon name="tune" />Inspector</span>
          <button class="icon-button collapse" title="Close the panel" aria-label="Close the inspector" @click="right.open = false"><Icon name="right_panel_close" /></button>
        </div>
        <div class="inspector-body">
          <LivePanel v-if="liveView && liveSel" :live="liveView" :selection="liveSel" :name-of="liveName" :class-of="liveClass" :types-of="liveTypes"
                     @select="liveSel = $event" @element="liveElement" @close="liveSel = undefined" />
          <template v-else-if="doc">
            <div class="roots">
              <button :class="{ active: selected === (doc.defs as any) }" @click="selected = doc.defs as any">Model</button>
              <button v-for="r in roots" :key="(r as any).id" :class="{ active: selected === r }" @click="selected = r">{{ kind(r) }}: {{ labelOf(r) }}</button>
            </div>
            <div v-if="multi.length > 1" class="contract-card multi-card">
              <b>{{ multi.length }} nodes selected</b>
              <p class="desc">The form shows the first one. Shift+click adds or removes a node; Shift+drag on the background selects the nodes in a frame.</p>
              <div class="card-actions">
                <button @click="copyToSystem"><Icon name="content_copy" />Copy</button>
                <button @click="duplicate"><Icon name="control_point_duplicate" />Duplicate</button>
                <button class="danger" @click="deleteSelection"><Icon name="delete" />Delete</button>
              </div>
            </div>
            <template v-if="selected">
              <h3><Icon v-if="selectedIcon" :name="selectedIcon" :size="18" />{{ selectedUnknown?.type ?? kind(selected) }} <small>{{ (selected as any).id }}</small></h3>
              <div v-for="(sc, i) in selectedContract" :key="i" class="contract-card">
                <div class="contract-card-head">
                  <span><Icon name="description" />Contract <b>{{ sc.use.name }}</b> <small v-if="sc.contract?.version">v{{ sc.contract.version }}</small></span>
                  <button v-if="sc.key" @click="showContract(sc.key, sc.use.operation)">in diagram</button>
                </div>
                <template v-if="sc.contract">
                  <code v-if="sc.op" class="sig">{{ signature(sc.op) }}<small v-if="sc.op.delivery !== 'VALUE'"> {{ sc.op.delivery }}</small></code>
                  <p v-if="sc.op?.description" class="desc">{{ sc.op.description }}</p>
                  <p v-if="sc.op?.exceptions.length" class="desc">throws: {{ sc.op.exceptions.join(', ') }}</p>
                  <p v-if="sc.use.operation && !sc.op" class="bad">This contract has no operation "{{ sc.use.operation }}".</p>
                </template>
                <p v-else-if="contracts" class="bad">The contract is not in the catalog of the broker.</p>
              </div>
              <div v-if="wireEnds" class="contract-card">
                <div class="card-title"><Icon name="link" />Wire</div>
                <div><small>from</small> <b>{{ wireEnds.from }}</b></div>
                <div><small>to</small> <b>{{ wireEnds.to }}</b></div>
              </div>
              <!-- an element of a class whose bundle is not there: kept as it is (unknown.ts) -->
              <div v-if="selectedUnknown" class="contract-card unknown-card">
                <b><Icon name="help" />unknown (is a bundle missing?)</b>
                <p class="desc">Class <code>{{ selectedUnknown.type }}</code> from <code>{{ selectedUnknown.nsURI || '?' }}</code>: no loaded bundle knows it.
                  Save keeps the element unchanged; you can edit it only with the bundle.</p>
              </div>
              <template v-else>
                <component :is="p.component" v-for="p in selectedPanels" :key="p.id + ':' + ((selected as any).id ?? '')" v-bind="panelProps"
                           @ports="openPorts(selected as unknown as FlowNode)" @select="(n: FlowNode) => (selected = n as unknown as EObject)"
                           @trigger="trigger(selected as unknown as FlowNode)" @open="openNode(selected as unknown as FlowNode)" />
                <ObjectEditor :key="(selected as any).id ?? kind(selected)" :obj="selected" :doc="doc" :rev="rev" />
              </template>
              <button v-if="isA(selected, 'FlowElement')" class="danger" @click="deleteSelection"><Icon name="delete" />Delete</button>
            </template>
            <p v-else class="empty">Select an element – or drag one from the palette onto the canvas.</p>
          </template>
        </div>
      </template>
      <div v-else class="rail">
        <button class="icon-button" title="Open the inspector" aria-label="Open the inspector" @click="right.open = true"><Icon name="right_panel_open" /></button>
        <button class="icon-button" title="Inspector" aria-label="Inspector" @click="right.open = true"><Icon name="tune" /></button>
      </div>
    </aside>

    <footer class="problems">
      <span v-if="!allProblems.length" class="ok"><Icon name="check_circle" />no problems</span>
      <button v-for="(p, i) in allProblems" :key="i" class="problem" :class="p.severity" @click="selectProblem(p)">
        <Icon :name="p.severity === 'error' ? 'error' : 'warning'" />{{ p.element }}: {{ p.message }}
      </button>
    </footer>
    <ContextMenu v-if="menu" :x="menu.x" :y="menu.y" :items="menu.items" @close="menu = undefined" />
  </div>
</template>
