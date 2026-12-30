import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Broker, buildRequest, contractNamed, implementationKey, implementationsOf, operationCallsVia, operationsOf, readCatalog,
  readingCallsVia,
} from '../src/index.js';

const xmi = readFileSync(new URL('./fixtures/pi-catalog.xmi', import.meta.url), 'utf8');
const RELAY = 'http://192.168.60.106:8096/runtime';

describe('catalog of the Pi broker (fixture, 2026-11-16)', () => {
  const catalog = readCatalog(xmi);

  it('reads contracts and implementations', () => {
    expect(catalog.contracts.length).toBe(45);
    expect(catalog.implementations.length).toBe(37);
    expect(operationsOf(contractNamed(catalog, 'matter.OnOff')!)).toEqual(
      ['off', 'on', 'toggle', 'offWithEffect', 'onWithRecallGlobalScene', 'onWithTimedOff', 'getState']);
  });

  it('selects implementations by contract and id glob', () => {
    expect(implementationsOf(catalog, 'matter.OnOff', 'matter:2/1').map(implementationKey)).toEqual(['matter:2/1']);
    expect(implementationsOf(catalog, 'matter.OnOff', 'matter:*/1').map(implementationKey)).toEqual(['matter:2/1', 'matter:5/1']);
    expect(implementationsOf(catalog, 'matter.OnOff', 'matter:1/1')).toEqual([]);
  });

  it('builds the REST call through the relay, with the owning contract', () => {
    const [plug] = implementationsOf(catalog, 'matter.OnOff', 'matter:2/1');
    const calls = operationCallsVia(plug, RELAY);
    const toggle = calls.find((c) => c.operation === 'toggle')!;
    expect(toggle).toMatchObject({ contract: 'matter.OnOff', method: 'POST', consumes: 'application/json',
      url: 'http://192.168.60.106:8096/runtime/192.168.60.106:8094/nodes/2/1/OnOff/toggle' });
    expect(readingCallsVia(plug, RELAY).map((c) => c.operation)).toEqual(['getState']);
  });

  it('sends a single modelled argument as the body itself', () => {
    const [plug] = implementationsOf(catalog, 'matter.OnOff', 'matter:2/1');
    const timed = operationCallsVia(plug, '').find((c) => c.operation === 'onWithTimedOff')!;
    expect(timed.inputs).toEqual([expect.objectContaining({ name: 'request', kind: 'object' })]);
    const { init } = buildRequest(timed, { request: { onTime: 50, offWaitTime: 0 } });
    expect(JSON.parse(init.body as string)).toEqual({ onTime: 50, offWaitTime: 0 });
  });

  it('puts the parameters of a QUERY binding into the query of a POST', () => {
    const call = { key: 'notify', group: '', contract: 'N', operation: 'notify', method: 'POST', url: 'http://h/notify', consumes: 'application/json', delivery: 'VALUE' };
    const input = (name: string, query?: string) => ({ name, type: 'EString', kind: 'string' as const, optional: true, query });
    const all = buildRequest({ ...call, inputs: [input('title', 'title'), input('text', 'msg')] }, { title: 'Fenster & Tür', text: 'a=b' });
    expect(all.url).toBe('http://h/notify?title=Fenster%20%26%20T%C3%BCr&msg=a%3Db');
    expect(all.init.body).toBeUndefined();
    const some = buildRequest({ ...call, inputs: [input('title', 'title'), input('text')] }, { title: 'x', text: 'y' });
    expect(some.url).toBe('http://h/notify?title=x');
    expect(JSON.parse(some.init.body as string)).toEqual({ text: 'y' });
  });

  it('Broker refuses ambiguous selectors and unknown operations', async () => {
    const fetcher = (async () => new Response(xmi)) as typeof fetch;
    const broker = new Broker({ url: 'http://broker', fetcher });
    await expect(broker.invoke('matter.OnOff', 'toggle', 'matter:*/1', {})).rejects.toThrow(/matches 2 implementations/);
    const [plug] = await broker.implementations('matter.OnOff', 'matter:2/1');
    await expect(broker.operationCall(plug, 'matter.OnOff', 'blink')).rejects.toThrow(/has no operation blink/);
  });

  it('Broker retries a failed GET once, never a POST', async () => {
    let calls = 0;
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/catalog/')) return new Response(xmi);
      calls++;
      if (calls === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ onOff: false }));
    }) as typeof fetch;
    const broker = new Broker({ url: 'http://broker', fetcher });
    expect(await broker.invoke('matter.OnOff', 'getState', 'matter:2/1', {})).toEqual([{ implementationId: 'matter:2/1', result: { onOff: false } }]);
    calls = 0;
    await expect(broker.invoke('matter.OnOff', 'toggle', 'matter:2/1', {})).rejects.toThrow(/fetch failed/);
    expect(calls).toBe(1);
  });
});

describe('services.ecore', () => {
  it('is byte-identical to the model of the vendored DDSR client (@ddsr/model)', () => {
    // vendor/README.md: both come from the same emf.services commit.
    const vendored = new URL('../../messaging/node_modules/@ddsr/model/model/ddsr.ecore', import.meta.url);
    expect(readFileSync(new URL('../model/services.ecore', import.meta.url), 'utf8')).toBe(readFileSync(vendored, 'utf8'));
  });
});

describe('catalog of the Pi broker with BROADCAST (fixture, 2026-11-18)', () => {
  const catalog = readCatalog(readFileSync(new URL('./fixtures/pi-catalog-2026-11-18.xmi', import.meta.url), 'utf8'));

  it('does not read a BROADCAST as state: GET …/stateChanges is an SSE stream that does not end', () => {
    const [sensor] = implementationsOf(catalog, 'matter.OccupancySensing', 'matter:1/2');
    const calls = operationCallsVia(sensor, '');
    expect(calls.find((c) => c.operation === 'stateChanges')).toMatchObject({ method: 'GET', delivery: 'BROADCAST' });
    expect(calls.find((c) => c.operation === 'getState')).toMatchObject({ delivery: 'VALUE' });
    expect(readingCallsVia(sensor, '').map((c) => c.operation)).toEqual(['getState']);
  });
});
