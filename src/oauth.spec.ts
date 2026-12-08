import assert = require('node:assert/strict');
import test = require('node:test');
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OAuthTokenManager, readCredentials, saveCredentials, validateSmartThingsURL } from './oauth';
import { validCallback, callbackAddress } from './oauthSetup';
import { RequestBudget } from './requestBudget';

async function fixture(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'smerdthings-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return join(directory, 'private.json');
}

test('OAuth refresh is coalesced, rotates both tokens and survives restart', async t => {
  const path = await fixture(t);
  const original = { clientId: 'example-client', clientSecret: 'example-secret', accessToken: 'expired-example',
    refreshToken: 'old-example-refresh', expiresAt: Date.now() - 1 };
  await saveCredentials(path, original);
  let exchanges = 0;
  const manager = new OAuthTokenManager(path, async (credentials, fields) => {
    exchanges++;
    assert.equal(fields.refresh_token, 'old-example-refresh');
    await new Promise(resolve => setTimeout(resolve, 10));
    return { ...credentials, accessToken: 'new-example', refreshToken: 'new-example-refresh', expiresAt: Date.now() + 86400000 };
  });
  t.after(() => manager.stop());
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, () => manager.accessToken())), Array(10).fill('new-example'));
  assert.equal(exchanges, 1);
  assert.equal((await readCredentials(path)).refreshToken, 'new-example-refresh');
  assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
  manager.stop();
  const restarted = new OAuthTokenManager(path);
  t.after(() => restarted.stop());
  assert.equal(await restarted.accessToken(), 'new-example');
});

test('failed OAuth renewal pauses concurrent callers rather than retrying a single-use token repeatedly', async t => {
  const path = await fixture(t);
  await saveCredentials(path, { clientId: 'example', clientSecret: 'example', accessToken: 'old', refreshToken: 'old', expiresAt: 1 });
  let exchanges = 0;
  const manager = new OAuthTokenManager(path, async () => {
    exchanges++;
    throw new Error('Account must be reconnected');
  });
  t.after(() => manager.stop());
  await assert.rejects(manager.accessToken(), /reconnected/);
  await assert.rejects(manager.accessToken(), /paused/);
  assert.equal(exchanges, 1);
});

test('frequent API reads do not postpone proactive renewal until token expiry', async t => {
  const path = await fixture(t);
  let now = Date.now();
  await saveCredentials(path, { clientId: 'example', clientSecret: 'example', accessToken: 'example-old',
    refreshToken: 'example-refresh', expiresAt: now + 86400000 });
  let renewals = 0;
  const manager = new OAuthTokenManager(path, async credentials => {
    renewals++;
    return { ...credentials, accessToken: 'example-renewed', refreshToken: 'example-rotated', expiresAt: now + 86400000 };
  }, () => now);
  t.after(() => manager.stop());
  await manager.accessToken();
  for (let hour = 1; hour <= 18; hour++) {
    now += 3600000;
    await manager.accessToken();
  }
  assert.equal(renewals, 1);
  assert.equal(await manager.accessToken(), 'example-renewed');
});
test('OAuth rejects public files, symbolic links and nonofficial destinations', async t => {
  const path = await fixture(t);
  await saveCredentials(path, { clientId: 'example', clientSecret: 'example' });
  await fs.chmod(path, 0o644);
  await assert.rejects(readCredentials(path), /owner-only/);
  await fs.chmod(path, 0o600);
  await fs.symlink(path, path + '.link');
  await assert.rejects(readCredentials(path + '.link'), /owner-only/);
  for (const url of ['http://api.smartthings.com/v1/devices', 'https://example.com/',
    'https://api.smartthings.com.example.com/', 'https://user@api.smartthings.com/']) {
    assert.throws(() => validateSmartThingsURL(url));
  }
  assert.equal(validateSmartThingsURL('https://api.smartthings.com/v1/devices'), 'https://api.smartthings.com/v1/devices');
  assert.throws(() => validateSmartThingsURL('https://spigot-regional.api.smartthings.com/filters/example/activate'));
  assert.equal(validateSmartThingsURL('https://spigot-regional.api.smartthings.com/filters/example/activate', true),
    'https://spigot-regional.api.smartthings.com/filters/example/activate');
});

test('OAuth callbacks reject wrong, duplicated and missing state', () => {
  assert.equal(validCallback(new URL('http://localhost/oauth/callback?state=example'), 'example'), true);
  for (const query of ['?state=wrong', '', '?state=example&state=example']) {
    assert.equal(validCallback(new URL('http://localhost/oauth/callback' + query), 'example'), false);
  }
  assert.equal(validCallback(new URL('http://localhost/other?state=example'), 'example'), false);
});

test('HTTPS callback is limited to private Tailnet addresses and never an external code relay', () => {
  assert.equal(callbackAddress('https://example-node.example-tailnet.ts.net:9449/oauth/callback').port, '9449');
  for (const url of ['https://example.com/oauth/callback', 'http://example.ts.net/oauth/callback',
    'https://example.ts.net/other', 'https://example.ts.net/oauth/callback?forward=true']) {
    assert.throws(() => callbackAddress(url));
  }
});

test('rolling request allowance survives restart, serializes reservations and preserves a command reserve', async t => {
  const path = await fixture(t);
  let now = Date.parse('2026-01-01T12:00:00Z');
  const budget = new RequestBudget(path, 10, () => now);
  await Promise.all(Array.from({ length: 9 }, () => budget.reserve(true)));
  await assert.rejects(budget.reserve(true), /allowance/);
  const restarted = new RequestBudget(path, 10, () => now);
  await restarted.reserve(false);
  await assert.rejects(restarted.reserve(false), /allowance/);
  now += 33 * 86400000;
  await restarted.reserve(true);
});
