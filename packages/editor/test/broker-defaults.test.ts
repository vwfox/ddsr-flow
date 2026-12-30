// The broker of a new flow: the server's own, else the local stack.
import { afterEach, expect, it } from 'vitest';
import './bundles-setup';
import { FlowDocument } from '../src/document';
import { brokerOf, setBrokerDefaults } from '../src/palette';

afterEach(() => setBrokerDefaults({}));
const settings = () => {
  const b = brokerOf(FlowDocument.create('x'));
  return { url: b.url, mqttUrl: b.mqttUrl || undefined, events: String(b.events), transport: String(b.transport) };
};
const local = settings();

it('is the local stack without a broker of the server', () => {
  expect(local.url).toBe('http://localhost:18887/ddsr/rest');
  expect(local.mqttUrl).toBe('mqtt://localhost:18830');
});

it('is the broker of the server, its events over SSE', () => {
  setBrokerDefaults({ url: 'http://portal:8887/ddsr/rest', mqttUrl: 'ssl://mqtt:8883' });
  const own = settings();
  expect(own.url).toBe('http://portal:8887/ddsr/rest');
  expect(own.mqttUrl).toBe('ssl://mqtt:8883');
  expect(own.events).not.toBe(local.events);
  expect(own.transport).toBe(local.transport);
});
