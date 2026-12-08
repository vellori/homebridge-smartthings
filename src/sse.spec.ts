import assert = require('node:assert/strict');
import test = require('node:test');
import { PassThrough } from 'stream';
import { Logger } from 'homebridge';
import { AxiosInstance } from 'axios';
import { SSEParser, EventFrame, subscriptionFilters, SmartThingsEventStream } from './sse';

test('SSE parser handles split lines, CRLF, comments and multiline data without replay', () => {
  const received: EventFrame[] = [];
  const parser = new SSEParser(frame => received.push(frame));
  parser.feed(':keepalive\r\neve');
  parser.feed('nt: DEVICE_EVENT\r');
  parser.feed('\ndata: {"example":\r\ndata: 1}\r\n\r');
  parser.feed('\nevent: CONTROL_EVENT\ndata: welcome\n\n');
  assert.deepEqual(received, [{ event: 'DEVICE_EVENT', data: '{"example":\n1}' },
    { event: 'CONTROL_EVENT', data: 'welcome' }]);
});

test('SSE bounds uncompleted frames and partitions filters within documented limits', () => {
  assert.throws(() => new SSEParser(() => undefined).feed('x'.repeat(256 * 1024 + 1)), /size limit/);
  const filters = subscriptionFilters(Array.from({ length: 39 }, (_, i) => `example-${i}`)) as any[];
  assert.deepEqual(filters.map(filter => filter.value.length), [10, 10, 10, 9]);
  assert.equal(filters.every(filter => filter.type === 'DEVICEIDS'), true);
  assert.throws(() => subscriptionFilters(Array(101).fill('example')), /100/);
});

test('event connection activates, delivers frames and shuts down without a reconnect or leaked subscription', async () => {
  const body = new PassThrough();
  let creates = 0;
  let deletes = 0;
  const connected: boolean[] = [];
  const received: unknown[] = [];
  const client = {
    post: async (_url: string, body: any) => {
      assert.equal(body.subscriptionFilters[0].type, 'LOCATIONIDS');
      assert.deepEqual(body.subscriptionFilters[0].value, ['example-location']);
 creates++; return { data: { subscriptionId: 'example-subscription',
      registrationUrl: 'https://api.smartthings.com/filters/example/activate' } };
},
    get: async () => ({ data: body, headers: { 'content-type': 'text/event-stream' } }),
    delete: async () => {
 deletes++;
},
  } as unknown as AxiosInstance;
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;
  const stream = new SmartThingsEventStream(client, ['example-device'], logger,
    event => {
      received.push(event); void stream.stop();
    }, value => connected.push(value), ['example-location']);
  const running = stream.start();
  body.write('event: CONTROL_EVENT\ndata: welcome\n\n');
  body.write('event: DEVICE_EVENT\ndata: {"eventType":"DEVICE_EVENT","deviceEvent":{"deviceId":"example-device"}}\n\n');
  await running;
  assert.equal(creates, 1);
  assert.equal(deletes, 1);
  assert.equal(received.length, 1);
  assert.deepEqual(connected, [true, false]);
});

test('a blocked SSE client stops instead of repeatedly retrying HTTP 418', async () => {
  let attempts = 0;
  const client = { post: async () => {
    attempts++;
    throw { response: { status: 418 } };
  } } as unknown as AxiosInstance;
  const logger = { error: () => undefined } as unknown as Logger;
  const stream = new SmartThingsEventStream(client, ['example'], logger, () => undefined, () => undefined);
  await stream.start();
  assert.equal(attempts, 1);
});
