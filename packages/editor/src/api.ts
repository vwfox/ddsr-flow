// Client of the ddsr-flow server REST API (packages/server/src/server.ts).
import type { Problem } from '@ddsr-flow/m2t';
import type { CatalogModel } from '@ddsr-flow/catalog';
import type { RedNodeDef } from './red.js';
import type { ServerBundle } from './bundle-loader.js';
import type { EffectiveTag, TagNode, TagRequest, TagTarget } from './tags.js';
import { at } from './base';

/** A stored model; a deployed engine model also says whether it runs now (and why not). */
export interface StoredFlow { name: string; deployed: boolean; engine?: boolean; running?: boolean; error?: string }
export interface NodeType { type: string; module: string; set: string; enabled: boolean }
export interface CatalogView {
  contracts: Array<{ name: string; version?: string; description?: string; operations: string[] }>;
  implementations: Array<{ implementationId: string; name?: string; provider?: string; contracts: string[] }>;
}

/** GET /api/engine (packages/engine BoxStatus, EngineEvent). */
export interface EngineView {
  deployments: Array<{ name: string; boxes: Array<{ id: string; name?: string; classifier?: string; active: string[]; instances: number }> }>;
  events: Array<{ at: number; type: string; deployment: string; box?: string; instance?: string; element?: string; operation?: string; message?: string }>;
}

/** An error of the server; noService: the broker has no tag service (404). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly noService = false) { super(message); }
}

export class Api {
  constructor(private readonly base = at('/api'), private readonly fetcher: typeof fetch = (...a) => fetch(...a)) {}

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const r = await this.fetcher(`${this.base}${path}`, init);
    const body = await r.json().catch(() => ({}));
    if (!r.ok && !(body && typeof body === 'object' && 'problems' in body)) {
      throw new Error((body as { error?: string }).error ?? `${init?.method ?? 'GET'} ${path}: HTTP ${r.status}`);
    }
    return body as T;
  }

  flows(): Promise<StoredFlow[]> { return this.json('/flows'); }

  /** The engine bundles of the server and how it loaded them (the editor loads their editor parts). */
  bundles(): Promise<{ mode: 'tsm' | 'plain'; bundles: ServerBundle[]; skipped?: Array<{ id: string; reason: string }>; shared?: Record<string, string> }> { return this.json('/bundles'); }

  async load(name: string): Promise<string> {
    const r = await this.fetcher(`${this.base}/flows/${encodeURIComponent(name)}`);
    if (!r.ok) throw new Error(`GET flow ${name}: HTTP ${r.status}`);
    return r.text();
  }

  /** The broker for new flows, as the server is configured; {} when it names none (or is older). */
  async brokerDefaults(): Promise<{ url?: string; mqttUrl?: string }> {
    const r = await this.fetcher(`${this.base}/broker-defaults`);
    return r.ok ? await r.json() as { url?: string; mqttUrl?: string } : {};
  }

  /** The display model of a stored flow (.flowdi), or undefined when it has none. */
  async loadDiagram(name: string): Promise<string | undefined> {
    const r = await this.fetcher(`${this.base}/flows/${encodeURIComponent(name)}/diagram`);
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error(`GET diagram ${name}: HTTP ${r.status}`);
    return r.text();
  }

  /** The binding model of a stored flow (.flowbind), or undefined when it has none. */
  async loadBinding(name: string): Promise<string | undefined> {
    const r = await this.fetcher(`${this.base}/flows/${encodeURIComponent(name)}/binding`);
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error(`GET binding ${name}: HTTP ${r.status}`);
    return r.text();
  }

  /**
   * Stores the flow model (the document that is deployed) and, when given, its binding model and
   * its display model. The problems are those after the last document the server checks (the
   * binding model: the brokers are there).
   */
  async save(name: string, xmi: string, flowdi?: string, flowbind?: string): Promise<{ problems: Problem[] }> {
    const xml = { 'content-type': 'application/xml' };
    let result = await this.json<{ problems: Problem[] }>(`/flows/${encodeURIComponent(name)}`, { method: 'PUT', headers: xml, body: xmi });
    if (flowbind !== undefined) result = await this.json<{ problems: Problem[] }>(`/flows/${encodeURIComponent(name)}/binding`, { method: 'PUT', headers: xml, body: flowbind });
    if (flowdi !== undefined) await this.json(`/flows/${encodeURIComponent(name)}/diagram`, { method: 'PUT', headers: xml, body: flowdi });
    return result;
  }

  deploy(name: string): Promise<{ problems: Problem[]; nodes?: number; engine?: boolean }> {
    return this.json(`/flows/${encodeURIComponent(name)}/deploy`, { method: 'POST' });
  }

  undeploy(name: string): Promise<{ ok: boolean }> {
    return this.json(`/flows/${encodeURIComponent(name)}/deploy`, { method: 'DELETE' });
  }

  /** Triggers a manual start of a deployed engine model: one token; the reason when the server refuses. */
  async trigger(deployment: string, element: string): Promise<{ token?: string; error?: string; status: number }> {
    const r = await this.fetcher(`${this.base}/engine/${encodeURIComponent(deployment)}/trigger/${encodeURIComponent(element)}`, { method: 'POST' });
    const body = await r.json().catch(() => ({})) as { token?: string; error?: string };
    return { ...body, status: r.status };
  }

  preview(name: string): Promise<unknown[]> { return this.json(`/flows/${encodeURIComponent(name)}/preview`); }

  /** Node types of the runtime with their definitions (red.ts RedNodeDef). */
  palette(): Promise<Array<NodeType & Partial<RedNodeDef>>> { return this.json('/palette'); }

  /** The button of an inject node of a deployed engine model. */
  injectRed(deployment: string, element: string): Promise<{ ok?: boolean; error?: string }> {
    return this.json(`/red/${encodeURIComponent(deployment)}/inject/${encodeURIComponent(element)}`, { method: 'POST' });
  }

  /** Contracts and implementations of a broker; refresh: read the catalog again (not the server's cached copy). */
  catalog(url: string, callBase?: string, refresh = false): Promise<CatalogView> {
    const q = new URLSearchParams({ url, ...(callBase ? { callBase } : {}), ...(refresh ? { refresh: '1' } : {}) });
    return this.json(`/catalog?${q}`);
  }

  /** The models the engine runs: their boxes with the active instances, and the latest engine events. */
  engine(): Promise<EngineView> { return this.json('/engine'); }

  /** Calls one operation of one implementation (an instance triggered by hand). */
  async invoke(req: { broker: { url: string; callBase?: string; transport?: string; mqttUrl?: string }; contract: string; operation: string; implementationId: string; args: Record<string, unknown> }):
    Promise<{ results?: Array<{ implementationId: string; result: unknown }>; error?: string; exception?: string }> {
    const r = await this.fetcher(`${this.base}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
    return r.json();
  }

  /** The catalog document of the broker (XMI): references to contracts and operations resolve against it. */
  async catalogXmi(url: string, callBase?: string, refresh = false): Promise<string> {
    const q = new URLSearchParams({ url, ...(callBase ? { callBase } : {}), ...(refresh ? { refresh: '1' } : {}) });
    const r = await this.fetcher(`${this.base}/catalog/xmi?${q}`);
    if (!r.ok) throw new Error(`GET catalog: HTTP ${r.status}`);
    return r.text();
  }

  /**
   * The Ecore of a payload model the server has (its local files, else the broker url): the classes
   * the catalog names by nsURI. Undefined when none has it (404) or the server is older.
   */
  async payloadModel(nsUri: string, url?: string): Promise<string | undefined> {
    const q = new URLSearchParams({ nsUri, ...(url ? { url } : {}) });
    const r = await this.fetcher(`${this.base}/models/content?${q}`);
    return r.ok ? r.text() : undefined;
  }

  /** The broker's contracts in full (signatures, exceptions, offers, data types). */
  contracts(url: string, callBase?: string, refresh = false): Promise<CatalogModel> {
    const q = new URLSearchParams({ url, ...(callBase ? { callBase } : {}), ...(refresh ? { refresh: '1' } : {}) });
    return this.json(`/contracts?${q}`);
  }

  /** A request of the tag routes (GET/POST/PUT/DELETE /api/tags/…): the JSON answer, or an ApiError. */
  private async tagCall<T>(method: string, path: string, query: Record<string, string> | URLSearchParams, body?: unknown): Promise<T> {
    const q = new URLSearchParams(query);
    const r = await this.fetcher(`${this.base}/tags/${path}?${q}`, {
      method, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const answer = await r.json().catch(() => ({})) as { error?: string; noService?: boolean };
    if (!r.ok) throw new ApiError(answer.error ?? `${method} /tags/${path}: HTTP ${r.status}`, r.status, !!answer.noService);
    return answer as T;
  }

  /** The tag tree of the broker. */
  async tagTree(url: string, refresh = false): Promise<TagNode[]> {
    return (await this.tagCall<{ tags: TagNode[] }>('GET', 'tree', { url, ...(refresh ? { refresh: '1' } : {}) })).tags;
  }

  /** The tags of many targets in one request; a target the broker did not answer for has an error. */
  async tagsOf(url: string, targets: TagTarget[], refresh = false): Promise<Array<TagTarget & { tags?: EffectiveTag[]; error?: string }>> {
    return (await this.tagCall<{ results: Array<TagTarget & { tags?: EffectiveTag[]; error?: string }> }>('POST', 'of', { url }, { targets, refresh })).results;
  }

  /** The keys of the targets of a kind that carry the tags (mode ANY: one of them, ALL: each). */
  findTagged(url: string, paths: string[], kind: string, mode: 'ANY' | 'ALL' = 'ANY'): Promise<{ kind: string; keys: string[] }> {
    const q = new URLSearchParams({ url, kind, mode });
    for (const p of paths) q.append('path', p);
    return this.tagCall('GET', 'find', q);
  }

  /** The open tag requests of the broker, oldest first. */
  async tagRequests(url: string): Promise<TagRequest[]> {
    return (await this.tagCall<{ requests: TagRequest[] }>('GET', 'requests', { url })).requests;
  }

  /** Creates a tag or changes one that is there; the path of the tag. */
  async putTag(url: string, tag: { parent: string; id: string; name?: string; description?: string; selfAssignable: boolean }): Promise<string> {
    const q: Record<string, string> = { url, id: tag.id, selfAssignable: String(tag.selfAssignable) };
    if (tag.parent) q.parent = tag.parent;
    if (tag.name !== undefined) q.name = tag.name;
    if (tag.description !== undefined) q.description = tag.description;
    return (await this.tagCall<{ path: string }>('PUT', 'tag', q)).path;
  }

  /** Removes a tag, its subtree and the assignments to them. */
  async removeTag(url: string, path: string): Promise<void> { await this.tagCall('DELETE', 'tag', { url, path }); }

  /** Assigns a tag to a target (on) or removes the assignment (off). */
  async assignTag(url: string, path: string, target: TagTarget, on: boolean): Promise<void> {
    await this.tagCall(on ? 'PUT' : 'DELETE', 'assignment', { url, path, kind: target.kind, key: target.key });
  }

  /** Accepts (the tag is created where needed and assigned) or discards a tag request. */
  async answerTagRequest(url: string, request: { path: string; target: TagTarget }, accept: boolean): Promise<void> {
    await this.tagCall(accept ? 'PUT' : 'DELETE', 'request', { url, path: request.path, kind: request.target.kind, key: request.target.key });
  }
}
