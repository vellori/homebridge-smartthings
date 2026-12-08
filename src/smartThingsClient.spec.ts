import assert = require('node:assert/strict');
import test = require('node:test');
import axios = require('axios');
import { Logger } from 'homebridge';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OAuthTokenManager, saveCredentials } from './oauth';
import {
  isTransientNetworkError,
  rateLimitResetMilliseconds,
  retryAfterMilliseconds,
  SmartThingsBackoffError,
  SmartThingsRequestCoordinator,
  createSmartThingsClient,
} from './smartThingsClient';

test('retryAfterMilliseconds parses seconds and HTTP dates', () => {
  assert.equal(retryAfterMilliseconds('12'), 12000);
  assert.equal(retryAfterMilliseconds(2), 2000);
  assert.equal(retryAfterMilliseconds('Thu, 01 Jan 1970 00:00:15 GMT', 10000), 5000);
  assert.equal(retryAfterMilliseconds('invalid'), undefined);
});

test('OAuth does not retry a physical command and renews rejected credentials before the next request', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'smerdthings-http-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'private.json');
  await saveCredentials(path, { clientId: 'example', clientSecret: 'example', accessToken: 'example-old',
    refreshToken: 'example-refresh', expiresAt: Date.now() + 86400000 });
  let renewals = 0;
  const oauth = new OAuthTokenManager(path, async credentials => {
    renewals++;
    return { ...credentials, accessToken: 'example-new', refreshToken: 'example-new-refresh', expiresAt: Date.now() + 86400000 };
  });
  t.after(() => oauth.stop());
  const client = createSmartThingsClient({ platform: 'HomeBridgeSmartThings', OAuthCredentialsFile: path },
    { warn: () => undefined } as unknown as Logger, oauth);
  let requests = 0;
  client.defaults.adapter = async config => {
    requests++;
    if (requests === 1) {
      throw new axios.AxiosError('Unauthorized', 'ERR_BAD_RESPONSE', config, undefined,
        { data: {}, status: 401, statusText: 'Unauthorized', headers: {}, config });
    }
    assert.equal(config.headers.Authorization, 'Bearer example-new');
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  };
  await assert.rejects(client.post('devices/example/commands', { commands: [] }), /Unauthorized/);
  assert.equal(requests, 1);
  await client.get('devices/example/status');
  assert.equal(requests, 2);
  assert.equal(renewals, 1);
  await assert.rejects(client.get('https://example.com/'), /official SmartThings/);
  assert.equal(requests, 2);
});

test('rateLimitResetMilliseconds parses SmartThings reset headers', () => {
  assert.equal(rateLimitResetMilliseconds('772638'), 772638);
  assert.equal(rateLimitResetMilliseconds(1500), 1500);
  assert.equal(rateLimitResetMilliseconds('invalid'), undefined);
});

test('isTransientNetworkError identifies retryable Axios failures', () => {
  assert.equal(isTransientNetworkError({ isAxiosError: true, response: undefined }), true);
  assert.equal(isTransientNetworkError({ isAxiosError: true, response: { status: 429 } }), true);
  assert.equal(isTransientNetworkError({ isAxiosError: true, response: { status: 503 } }), true);
  assert.equal(isTransientNetworkError({ isAxiosError: true, response: { status: 401 } }), false);
  assert.equal(isTransientNetworkError(new SmartThingsBackoffError('paused')), true);
  assert.equal(isTransientNetworkError(new Error('not axios')), false);
});

test('coordinator bounds concurrency and queue waiting time', async () => {
  let releaseFirst: (() => void) | undefined;
  let dispatched = 0;
  const client = axios.default.create({
    adapter: async config => {
      dispatched++;
      if (dispatched === 1) {
        await new Promise<void>(resolve => releaseFirst = resolve);
      }
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
    },
  });
  const logger = { warn: () => undefined } as unknown as Logger;
  new SmartThingsRequestCoordinator(1, 25, logger).attach(client);

  const first = client.get('/first');
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = client.get('/second');
  await assert.rejects(second, /Timed out waiting|request queue is full/);
  assert.equal(dispatched, 1);

  releaseFirst?.();
  await first;
});

test('requests attempted during backoff do not extend the original pause', async () => {
  let dispatched = 0;
  const warnings: string[] = [];
  const client = axios.default.create({
    adapter: async config => {
      dispatched++;
      if (dispatched === 1) {
        throw new axios.AxiosError(
          'temporary upstream failure',
          'ERR_BAD_RESPONSE',
          config,
          undefined,
          { data: {}, status: 503, statusText: 'Unavailable', headers: {}, config },
        );
      }
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
    },
  });
  const logger = { warn: (message: string) => warnings.push(message) } as unknown as Logger;
  new SmartThingsRequestCoordinator(1, 100, logger).attach(client);

  await assert.rejects(client.get('/trigger'), /temporary upstream failure/);
  await assert.rejects(client.get('/during-pause'), SmartThingsBackoffError);
  await new Promise(resolve => setTimeout(resolve, 1050));
  await client.get('/after-pause');

  assert.equal(dispatched, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /pausing API requests for 1 seconds/);
});
