// The tag service of a DDSR broker (contract Tags, REST root `<broker>/tags`, emf.services
// docs/TAGS.md) for the editor. The server reads the XMI answers of the broker and gives JSON.
//
// Read routes (all hosts, like the passthrough of the payload models):
//   GET  /api/tags/tree?url=                     { tags: TagNode[] } (the tree; path is computed from the ids)
//   GET  /api/tags/of?url=&kind=&key=            { target, tags: [{ path, origin }] }
//   POST /api/tags/of?url=  { targets, refresh? } { results: [{ kind, key, tags } | { kind, key, error }] }
//                                                the tags of many targets in one request of the editor
//   GET  /api/tags/find?url=&path=…&mode=&kind=  { kind, keys }
//   GET  /api/tags/requests?url=                 { requests: [{ path, requestedBy?, requestedAt?, target }] }
// Write routes (the same hosts as save and deploy: all):
//   PUT    /api/tags/tag?url=&parent=&id=&name=&description=&selfAssignable=  { path }
//   DELETE /api/tags/tag?url=&path=
//   PUT    /api/tags/assignment?url=&path=&kind=&key=   DELETE the same: unassign
//   PUT    /api/tags/request?url=&path=&kind=&key=      accept a request; DELETE: discard it
// A broker without the tag service answers 404: the routes give 404 { error, noService: true }.
//
// The broker runs on a small device: the answers of tree and of are kept for a short time (TTL,
// default 30 s) per broker; a write through this server or `refresh` reads again. POST /api/tags/of
// asks the broker with a small number of requests at the same time.
import type express from 'express';
import type { Request, Response } from 'express';
import { brokerAccess } from '@ddsr-flow/messaging';

/** One element of an XML document: name (with prefix), attributes, children, text. */
export interface XmlElement { name: string; attrs: Record<string, string>; children: XmlElement[]; text: string }

const unescapeXml = (s: string) =>
  s.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g, (_, e?: string, d?: string, h?: string) =>
    e ? ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e]! : String.fromCodePoint(d ? Number(d) : parseInt(h!, 16)));

/** A small XML reader for the XMI answers of the broker (no DTD, no CDATA). Gives the root element. */
export function parseXml(text: string): XmlElement | undefined {
  const root: XmlElement = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (const m of text.matchAll(re)) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { top.text += unescapeXml(m[5]); continue; }
    if (!m[2]) continue; // comment, processing instruction
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const attrs: Record<string, string> = {};
    for (const a of m[3].matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescapeXml(a[2] ?? a[3] ?? '');
    const el: XmlElement = { name: m[2], attrs, children: [], text: '' };
    top.children.push(el);
    if (!m[4]) stack.push(el);
  }
  return root.children[0];
}

const local = (name: string) => name.slice(name.indexOf(':') + 1);
const childrenNamed = (e: XmlElement | undefined, name: string) => (e?.children ?? []).filter((c) => local(c.name) === name);

/** A target of the tag service: kind and key (TAGS.md "Targets"). */
export interface TagTarget { kind: string; key: string }
/** One tag of the tree, with its path (the ids from the root down). */
export interface TagNode {
  id: string; path: string; name?: string; description?: string; selfAssignable: boolean;
  formerPaths?: string[]; children: TagNode[];
}
export type TagOrigin = 'SOURCE' | 'ADMIN' | 'RULE';
export interface EffectiveTag { path: string; origin: TagOrigin }
export interface TagRequest { path: string; requestedBy?: string; requestedAt?: string; target: TagTarget }

const targetOf = (e: XmlElement | undefined): TagTarget => ({ kind: e?.attrs.kind ?? '', key: e?.attrs.key ?? '' });

/** Many-valued attribute: as elements (`<keys>a</keys>`, the XMI default) or as one attribute (space-separated). */
function many(e: XmlElement | undefined, name: string): string[] {
  const els = childrenNamed(e, name).map((c) => c.text.trim());
  if (els.length) return els;
  return e?.attrs[name] ? e.attrs[name].split(/\s+/).filter(Boolean) : [];
}

/** The tree of a TagRegistry document (GET /tags/tree). */
export function parseTagTree(xmi: string): TagNode[] {
  const node = (e: XmlElement, parent?: string): TagNode => {
    const id = e.attrs.id ?? '';
    const path = parent ? `${parent}/${id}` : id;
    const formerPaths = many(e, 'formerPaths');
    return {
      id, path,
      ...(e.attrs.name ? { name: e.attrs.name } : {}),
      ...(e.attrs.description ? { description: e.attrs.description } : {}),
      selfAssignable: e.attrs.selfAssignable === 'true',
      ...(formerPaths.length ? { formerPaths } : {}),
      children: childrenNamed(e, 'children').map((c) => node(c, path)),
    };
  };
  return childrenNamed(parseXml(xmi), 'tags').map((e) => node(e));
}

/** The tags of a TaggedTarget document (GET /tags/of); no origin attribute: SOURCE (the XMI default). */
export function parseTaggedTarget(xmi: string): { target: TagTarget; tags: EffectiveTag[] } {
  const root = parseXml(xmi);
  return {
    target: targetOf(childrenNamed(root, 'target')[0]),
    tags: childrenNamed(root, 'tags').map((t) => ({ path: t.attrs.path ?? '', origin: (t.attrs.origin ?? 'SOURCE') as TagOrigin })),
  };
}

/** A FoundTargets document (GET /tags/find). */
export function parseFoundTargets(xmi: string): { kind?: string; keys: string[] } {
  const root = parseXml(xmi);
  return { ...(root?.attrs.kind ? { kind: root.attrs.kind } : {}), keys: many(root, 'keys') };
}

/** The open requests of a TagRegistry document (GET /tags/requests), oldest first (as the broker gives them). */
export function parseTagRequests(xmi: string): TagRequest[] {
  return childrenNamed(parseXml(xmi), 'requests').map((r) => ({
    path: r.attrs.path ?? '',
    ...(r.attrs.requestedBy ? { requestedBy: r.attrs.requestedBy } : {}),
    ...(r.attrs.requestedAt ? { requestedAt: r.attrs.requestedAt } : {}),
    target: targetOf(childrenNamed(r, 'target')[0]),
  }));
}

/** An error answer of the broker, with its HTTP status. */
class BrokerError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface TagProxyOptions {
  /** Default: the global fetch at the time of the call (tests replace it). */
  fetcher?: typeof fetch;
  /** How long an answer of tree and of is kept (ms, default 30000). */
  ttlMs?: number;
  /** How many requests POST /api/tags/of sends to the broker at the same time (default 4). */
  parallel?: number;
}

const BROKER_URL = /^https?:\/\//;
const root = (url: string) => url.replace(/\/+$/, '');

export class TagProxy {
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(readonly options: TagProxyOptions = {}) {}

  /** Sends one request to the tag service of the broker; the text of the answer, or a BrokerError. */
  private async call(url: string, method: string, path: string, query: URLSearchParams, auth?: string): Promise<string> {
    const qs = query.toString();
    const target = `${root(url)}/tags/${path}${qs ? `?${qs}` : ''}`;
    let r: globalThis.Response;
    try {
      // the server's own login only to read: a change needs the login of who makes it
      const own = method === 'GET' ? brokerAccess().fetcher : undefined;
      r = await (this.options.fetcher ?? own ?? globalThis.fetch)(target, {
        method, headers: { accept: 'application/xml', ...(auth ? { authorization: auth } : {}) }, signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new BrokerError(502, `${method} ${target}: ${(err as Error).message}`);
    }
    const text = await r.text();
    if (!r.ok) {
      const detail = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      throw new BrokerError(r.status, `${method} ${target}: HTTP ${r.status}${detail ? ` ${detail}` : ''}`);
    }
    return text;
  }

  /** A read with the cache (key per broker), refresh: read again. */
  private cached<T>(url: string, key: string, refresh: boolean, read: () => Promise<T>): Promise<T> {
    const k = `${root(url)}|${key}`;
    const now = Date.now();
    const e = this.cache.get(k);
    if (!refresh && e && now - e.at < (this.options.ttlMs ?? 30_000)) return e.value as Promise<T>;
    const value = read();
    this.cache.set(k, { at: now, value });
    // a failed read is not kept
    value.catch(() => { if (this.cache.get(k)?.value === value) this.cache.delete(k); });
    return value;
  }

  /** After a write: forget what is kept for this broker. */
  private forget(url: string): void {
    const prefix = `${root(url)}|`;
    for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k);
  }

  tree(url: string, refresh = false, auth?: string): Promise<TagNode[]> {
    return this.cached(url, 'tree', refresh, async () => parseTagTree(await this.call(url, 'GET', 'tree', new URLSearchParams(), auth)));
  }

  of(url: string, target: TagTarget, refresh = false, auth?: string): Promise<EffectiveTag[]> {
    return this.cached(url, `of|${target.kind}|${target.key}`, refresh, async () => {
      try {
        return parseTaggedTarget(await this.call(url, 'GET', 'of', new URLSearchParams(target as unknown as Record<string, string>), auth)).tags;
      } catch (err) {
        // 404 for one target: the broker has no tag service, or it does not know the target
        if (err instanceof BrokerError && err.status === 404) return [];
        throw err;
      }
    });
  }

  /** The tags of many targets; at most `parallel` requests at the broker at the same time. */
  async ofMany(url: string, targets: TagTarget[], refresh = false, auth?: string): Promise<Array<TagTarget & ({ tags: EffectiveTag[] } | { error: string })>> {
    const out: Array<TagTarget & ({ tags: EffectiveTag[] } | { error: string })> = new Array(targets.length);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const i = next++;
        const t = targets[i];
        try { out[i] = { ...t, tags: await this.of(url, t, refresh, auth) }; } catch (err) { out[i] = { ...t, error: (err as Error).message }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.options.parallel ?? 4, targets.length) }, worker));
    return out;
  }

  routes(app: express.Express): void {
    const auth = (req: Request) => req.headers.authorization;
    const q = (req: Request, name: string) => (typeof req.query[name] === 'string' ? (req.query[name] as string) : undefined);
    /** The broker URL of the request, or a 400 answer. */
    const brokerOf = (req: Request, res: Response) => {
      const url = q(req, 'url') ?? '';
      if (BROKER_URL.test(url)) return url;
      res.status(400).json({ error: 'url must be an http(s) broker URL' });
      return undefined;
    };
    const fail = (res: Response, err: unknown) => {
      if (res.headersSent) return;
      const status = err instanceof BrokerError ? err.status : 500;
      res.status(status >= 400 && status < 600 ? status : 502).json({ error: (err as Error).message, ...(status === 404 ? { noService: true } : {}) });
    };
    /** The query parameters named, those that are given (empty strings too: an empty parent is a root). */
    const pick = (req: Request, names: string[], required: string[]) => {
      const p = new URLSearchParams();
      for (const n of names) { const v = q(req, n); if (v !== undefined) p.set(n, v); }
      const missing = required.filter((n) => !p.get(n));
      return { params: p, missing };
    };

    app.get('/api/tags/tree', async (req, res) => {
      const url = brokerOf(req, res);
      if (!url) return;
      res.set('cache-control', 'no-store');
      try { res.json({ tags: await this.tree(url, !!q(req, 'refresh'), auth(req)) }); } catch (err) { fail(res, err); }
    });
    app.get('/api/tags/of', async (req, res) => {
      const url = brokerOf(req, res);
      if (!url) return;
      const kind = q(req, 'kind'), key = q(req, 'key');
      if (!kind || !key) return res.status(400).json({ error: 'kind and key are needed' });
      res.set('cache-control', 'no-store');
      try { res.json({ target: { kind, key }, tags: await this.of(url, { kind, key }, !!q(req, 'refresh'), auth(req)) }); } catch (err) { fail(res, err); }
    });
    app.post('/api/tags/of', async (req, res) => {
      const url = brokerOf(req, res);
      if (!url) return;
      const body = (req.body ?? {}) as { targets?: unknown; refresh?: boolean };
      const targets = Array.isArray(body.targets) ? body.targets as TagTarget[] : undefined;
      if (!targets || targets.some((t) => !t || typeof t.kind !== 'string' || typeof t.key !== 'string' || !t.kind || !t.key)) {
        return res.status(400).json({ error: 'body: { targets: [{ kind, key }] }' });
      }
      if (targets.length > 1000) return res.status(400).json({ error: 'at most 1000 targets' });
      res.set('cache-control', 'no-store');
      try {
        // the tree first: a broker without the tag service answers 404 once, not once per target
        if (targets.length) await this.tree(url, false, auth(req));
        res.json({ results: await this.ofMany(url, targets, !!body.refresh, auth(req)) });
      } catch (err) { fail(res, err); }
    });
    app.get('/api/tags/find', async (req, res) => {
      const url = brokerOf(req, res);
      if (!url) return;
      const paths = ([] as unknown[]).concat(req.query.path ?? []).filter((p): p is string => typeof p === 'string' && !!p);
      const kind = q(req, 'kind');
      if (!paths.length || !kind) return res.status(400).json({ error: 'path and kind are needed' });
      const p = new URLSearchParams();
      for (const path of paths) p.append('path', path);
      const mode = q(req, 'mode');
      if (mode) {
        if (mode !== 'ANY' && mode !== 'ALL') return res.status(400).json({ error: 'mode is ANY or ALL' });
        p.set('mode', mode);
      }
      p.set('kind', kind);
      res.set('cache-control', 'no-store');
      try {
        const found = parseFoundTargets(await this.call(url, 'GET', 'find', p, auth(req)));
        res.json({ kind: found.kind ?? kind, keys: found.keys });
      } catch (err) { fail(res, err); }
    });
    app.get('/api/tags/requests', async (req, res) => {
      const url = brokerOf(req, res);
      if (!url) return;
      res.set('cache-control', 'no-store');
      try { res.json({ requests: parseTagRequests(await this.call(url, 'GET', 'requests', new URLSearchParams(), auth(req))) }); } catch (err) { fail(res, err); }
    });

    /** A write: the parameters go to the broker as they are; then the kept answers of this broker are old. */
    const write = (method: 'PUT' | 'DELETE', path: string, names: string[], required: string[], answer: (text: string) => unknown) =>
      async (req: Request, res: Response) => {
        const url = brokerOf(req, res);
        if (!url) return;
        const { params, missing } = pick(req, names, required);
        if (missing.length) return res.status(400).json({ error: `${missing.join(', ')} needed` });
        try {
          const text = await this.call(url, method, path, params, auth(req));
          this.forget(url);
          res.json(answer(text));
        } catch (err) {
          this.forget(url);
          fail(res, err);
        }
      };
    const ok = () => ({ ok: true });
    app.put('/api/tags/tag', write('PUT', 'tag', ['parent', 'id', 'name', 'description', 'selfAssignable'], ['id'], (t) => ({ path: t.trim() })));
    app.delete('/api/tags/tag', write('DELETE', 'tag', ['path'], ['path'], ok));
    app.put('/api/tags/assignment', write('PUT', 'assignment', ['path', 'kind', 'key'], ['path', 'kind', 'key'], ok));
    app.delete('/api/tags/assignment', write('DELETE', 'assignment', ['path', 'kind', 'key'], ['path', 'kind', 'key'], ok));
    app.put('/api/tags/request', write('PUT', 'request', ['path', 'kind', 'key'], ['path', 'kind', 'key'], ok));
    app.delete('/api/tags/request', write('DELETE', 'request', ['path', 'kind', 'key'], ['path', 'kind', 'key'], ok));
  }
}
