// Taken over from daanse-board-ddsr packages/datasource-ddsr/src/catalog (commit 5ea5265);
// changes for ddsr-flow are marked "ddsr-flow:".
import type { EObject } from '@emfts/core';
import { all, className, get, text } from './model.js';

export type InputKind = 'number' | 'boolean' | 'string' | 'object';

export interface OperationInput {
  name: string;
  /** The type the contract declares, e.g. EInt. */
  type: string;
  kind: InputKind;
  optional: boolean;
  description?: string;
  /** ddsr-flow: the name in the query, when the binding puts the parameter there. */
  query?: string;
}

export interface OperationCall {
  /** Unique within its implementation: the binding's name, else the operation's. */
  key: string;
  /** What the binding's name says before its last dot, e.g. the contract name. */
  group: string;
  /** ddsr-flow: name of the contract (ServiceInterface) that owns the operation. */
  contract: string;
  /** The contract operation's name. */
  operation: string;
  description?: string;
  method: string;
  /** host + basePath + path, path templates still in place. */
  url: string;
  inputs: OperationInput[];
  /** ddsr-flow: media type of the request body from the binding's consumes (default JSON). */
  consumes: string;
  /** ddsr-flow: delivery of the return value (VALUE, PROMISE, STREAM, BROADCAST); VALUE when not set. */
  delivery: string;
}

export interface CallResult {
  call: string;
  status: string;
  ok: boolean;
  body: string;
}

const NUMERIC = /Int|Long|Short|Double|Float|Byte|Decimal|Number/;
const BOOLEAN = /Boolean/;
function kindOf(type: string, isClass: boolean): InputKind {
  // ddsr-flow: a modelled argument (an EClass, also as unresolved proxy) is passed as a JSON object
  if (isClass) return 'object';
  if (BOOLEAN.test(type)) return 'boolean';
  if (NUMERIC.test(type)) return 'number';
  return 'string';
}

function inputOf(parameter: EObject): OperationInput {
  const eType = get(parameter, 'eType') as EObject | undefined;
  const type: string = get(eType, 'name') ?? get(parameter, 'type') ?? 'EString';
  return {
    name: get(parameter, 'name') ?? '',
    type,
    kind: kindOf(type, className(eType) === 'EClass'),
    optional: get(parameter, 'optional') === true,
    description: get(parameter, 'description') ?? undefined,
  };
}

function byIndex(parameters: EObject[]): EObject[] {
  return parameters
    .map((parameter, position) => ({ parameter, position, index: Number(get(parameter, 'index') ?? 0) }))
    .sort((a, b) => a.index - b.index || a.position - b.position)
    .map(({ parameter }) => parameter);
}

/** ddsr-flow: the parameters the binding puts into the query, with their names there. BODY is the model's default. */
function queryNames(binding: EObject): Map<string, string> {
  const names = new Map<string, string>();
  for (const b of all(binding, 'parameterBindings')) {
    const name = get(get(b, 'parameter') as EObject | undefined, 'name') as string | undefined;
    if (name && text(get(b, 'binding')) === 'QUERY') names.set(name, (get(b, 'wireName') as string | undefined) || name);
  }
  return names;
}

/** The call goes to callBase + host:port when a relay is set ("http://pi:8096/runtime"). */
export function viaCallBase(host: string, callBase?: string): string {
  const base = typeof callBase === 'string' ? callBase.trim() : '';
  if (!base || !host) return host;
  const authority = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');
  return `${base.replace(/\/+$/, '')}/${authority}`;
}

export function operationCalls(implementation: EObject): OperationCall[] {
  return operationCallsVia(implementation, '');
}

export function operationCallsVia(implementation: EObject, callBase: string | undefined): OperationCall[] {
  const seen = new Set<string>();
  return all(implementation, 'flavors').flatMap((flavor) => {
    if (className(flavor) !== 'RestFlavor') return [];
    const base = `${viaCallBase(get(flavor, 'host') ?? '', callBase)}${get(flavor, 'basePath') ?? ''}`;
    return all(flavor, 'operationFlavors').map((binding) => {
      const operation = get(binding, 'operation') as EObject | undefined;
      const operationName: string = get(operation, 'name') ?? get(binding, 'name') ?? '';
      let key: string = get(binding, 'name') ?? operationName;
      for (let n = 2; seen.has(key); n++) key = `${get(binding, 'name') ?? operationName}#${n}`;
      seen.add(key);
      const group = key.includes('.') ? key.slice(0, key.lastIndexOf('.')) : '';
      const query = queryNames(binding);
      const owner = operation?.eContainer() as EObject | undefined;
      return {
        key,
        group,
        contract: (get(owner, 'name') as string | undefined) ?? group,
        operation: operationName,
        description: get(operation, 'description') ?? undefined,
        method: text(get(binding, 'method')) || 'POST',
        url: base + (get(binding, 'path') ?? ''),
        inputs: byIndex(all(operation, 'parameters')).map(inputOf)
          .map((i) => (query.has(i.name) ? { ...i, query: query.get(i.name) } : i)),
        consumes: (all<string>(binding, 'consumes')[0] as string | undefined) ?? 'application/json',
        delivery: text(get(get(operation, 'returnValue'), 'delivery')) || 'VALUE',
      };
    });
  });
}

export function coerce(input: OperationInput, value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (input.kind === 'number') {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isNaN(n) ? undefined : n;
  }
  if (input.kind === 'boolean') {
    if (typeof value === 'string') return value === 'true' || value === '1' || value === 'on';
    return Boolean(value);
  }
  return value;
}

function withQuery(url: string, values: Array<[string, unknown]>): string {
  if (!values.length) return url;
  return url + (url.includes('?') ? '&' : '?') + values.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
}

export function buildRequest(call: OperationCall, args: Record<string, unknown>): { url: string; init: RequestInit } {
  const values: Record<string, unknown> = {};
  for (const input of call.inputs) {
    const value = coerce(input, args[input.name]);
    if (value !== undefined) values[input.name] = value;
  }
  let url = call.url.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const value = values[name];
    delete values[name];
    return encodeURIComponent(value === undefined ? '' : String(value));
  });
  const method = call.method.toUpperCase();
  const queryOf = new Map(call.inputs.flatMap((i) => (i.query ? [[i.name, i.query] as const] : [])));
  if (method === 'GET' || method === 'DELETE') {
    return { url: withQuery(url, Object.entries(values).map(([k, v]) => [queryOf.get(k) ?? k, v])), init: { method, headers: { accept: 'application/json' } } };
  }
  // ddsr-flow: what the binding puts into the query goes there, the rest into the body
  const inQuery = Object.entries(values).filter(([k]) => queryOf.has(k));
  url = withQuery(url, inQuery.map(([k, v]) => [queryOf.get(k)!, v]));
  for (const [k] of inQuery) delete values[k];
  if (call.inputs.length && call.inputs.every((i) => i.query)) return { url, init: { method, headers: { accept: 'application/json' } } };
  // ddsr-flow: a single modelled argument is the body itself (the Matter runtime expects the
  // command struct, e.g. OnWithTimedOffCommand, not {request: {...}}).
  const objects = call.inputs.filter((i) => i.kind === 'object');
  const body = objects.length === 1 && call.inputs.length === 1 ? (values[objects[0].name] ?? {}) : values;
  return { url, init: { method, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) } };
}

export async function invoke(
  call: OperationCall,
  args: Record<string, unknown>,
  fetcher: typeof fetch = (...a) => fetch(...a),
): Promise<CallResult> {
  const { url, init } = buildRequest(call, args);
  const label = `${init.method} ${url}`;
  try {
    const response = await fetcher(url, init);
    const raw = await response.text();
    let body = raw;
    try {
      body = JSON.stringify(JSON.parse(raw), null, 1);
    } catch {
      /* not JSON */
    }
    return { call: label, status: `${response.status} ${response.statusText}`.trim(), ok: response.ok, body };
  } catch (error) {
    return { call: label, status: '', ok: false, body: (error as Error).message };
  }
}

/** ddsr-flow: an HTTP error of an operation call, with the declared exception name when the body names one. */
export class CallError extends Error {
  constructor(message: string, readonly status: number, readonly exception?: string, readonly body?: unknown) {
    super(message);
  }
}

/**
 * ddsr-flow: calls an operation and returns the parsed answer; throws CallError on HTTP errors.
 * A GET is retried once when the connection fails (Phase 0: reused keep-alive sockets of the
 * Matter runtime fail sporadically). Other methods are never retried: they may switch devices.
 */
export async function call(
  op: OperationCall,
  args: Record<string, unknown>,
  fetcher: typeof fetch = (...a) => fetch(...a),
): Promise<unknown> {
  const { url, init } = buildRequest(op, args);
  let response: Response;
  try {
    response = await fetcher(url, init);
  } catch (error) {
    if (init.method !== 'GET') throw new CallError(`${init.method} ${url}: ${causeOf(error)}`, 0);
    try {
      response = await fetcher(url, init);
    } catch (again) {
      throw new CallError(`${init.method} ${url}: ${causeOf(again)} (after retry)`, 0);
    }
  }
  const raw = await response.text();
  let body: unknown = raw;
  try { body = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
  if (!response.ok) {
    const exception = typeof body === 'object' && body ? ((body as Record<string, unknown>).exception ?? (body as Record<string, unknown>).type) as string | undefined : undefined;
    throw new CallError(`${init.method} ${url}: HTTP ${response.status} ${raw.slice(0, 200)}`, response.status, exception, body);
  }
  return body;
}

function causeOf(error: unknown): string {
  const e = error as { cause?: { code?: string; message?: string }; message?: string };
  return e.cause?.code ?? e.cause?.message ?? e.message ?? String(error);
}
