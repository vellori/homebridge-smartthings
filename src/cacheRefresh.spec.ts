import assert = require('node:assert/strict');
import test = require('node:test');
import hap = require('hap-nodejs');
import { IKHomeBridgeHomebridgePlatform } from './platform';

function sensor(key: string, label: string) {
  return { deviceId: hap.uuid.generate(key), label, manufacturerName: 'Example',
    components: [{ id: 'main', capabilities: [{ id: 'temperatureMeasurement' }] }] };
}

function platformFixture(config: object) {
  const removed: string[] = [];
  const updated: string[] = [];
  const api: any = { hap, on() {},
    unregisterPlatformAccessories(_plugin, _platform, devices) {
      removed.push(...devices.map(device => device.UUID));
    },
    updatePlatformAccessories(devices) {
      updated.push(...devices.map(device => device.UUID));
    },
  };
  const log: any = { info() {}, debug() {}, warn() {}, error() {} };
  const platform = new IKHomeBridgeHomebridgePlatform(log, { platform: 'Example', name: 'Example', ...config }, api);
  const cache = device => {
    const acc: any = new hap.Accessory(device.label, device.deviceId);
    acc.context = { device };
    acc.addService(hap.Service.TemperatureSensor);
    acc.addService(hap.Service.HumiditySensor);
    platform.configureAccessory(acc);
    return acc;
  };
  return { platform, cache, removed, updated };
}

test('OAuth exclusions remove only deliberate matches, with current names taking priority', async () => {
  const old = sensor('old', 'Old label');
  const missing = sensor('missing', 'Missing');
  const hidden = sensor('hidden', 'Hidden');
  const ignored = sensor('ignored', 'Ignore this');
  const linked = sensor('linked', 'Linked device');
  const byId = sensor('by-id', 'Duplicate');
  const { platform, cache, removed } = platformFixture({
    IgnoreDevices: ['old label', 'ignore this', 'hidden'],
    IgnoreDeviceRules: [{ label: 'Linked *' }, { deviceId: byId.deviceId }, { deviceId: '*', label: 'Missing' }],
  });
  [old, missing, hidden, ignored, linked, byId].forEach(cache);
  platform.smartThingsClient.get = async (): Promise<any> => ({ data: { items: [{ ...old, label: 'New label' }, ignored, linked] } });
  const live = await platform.getOnlineDevices();
  platform['removeExcludedAccessories'](live);
  assert.deepEqual(removed, [hidden.deviceId, ignored.deviceId, linked.deviceId, byId.deviceId]);
  assert.deepEqual(platform.accessories.map(a => a.UUID), [old.deviceId, missing.deviceId]);
  platform['removeExcludedAccessories'](live);
  assert.equal(removed.length, 4);
});

test('refresh keeps the same accessory and matching services, skipping ambiguous names and unselected devices', () => {
  const unique = sensor('unique', 'Example climate');
  const left = sensor('left', 'Duplicate');
  const right = sensor('right', 'Duplicate');
  const other = sensor('other', 'Other sensor');
  const { platform, cache, removed, updated } = platformFixture({
    RefreshCachedAccessories: ['Example Climate', 'Duplicate', right.deviceId, 'Other*', 'Absent'],
    PollSensorsSeconds: 0,
  });
  const data = [unique, left, right, other];
  const accessories = data.map(cache);
  const kept = accessories.map(a => a.getService(hap.Service.TemperatureSensor));
  platform.discoverDevices(data);
  assert.deepEqual(removed, []);
  assert.deepEqual(updated, data.map(d => d.deviceId));
  assert.deepEqual(accessories.map(a => !!a.getService(hap.Service.HumiditySensor)), [false, true, false, true]);
  accessories.forEach((a, i) => {
    assert.equal(a, platform.accessories[i]);
    assert.equal(a.getService(hap.Service.TemperatureSensor), kept[i]);
    assert.ok(a.getService(hap.Service.AccessoryInformation));
  });
});

test('an empty OAuth inventory or an unsupported device cannot prune unselected cache entries', () => {
  const example = sensor('unsupported', 'Unsupported');
  const { platform, cache, removed, updated } = platformFixture({ RefreshCachedAccessories: [example.deviceId] });
  const accessory = cache(example);
  platform['removeExcludedAccessories']([]);
  platform.discoverDevices([{ ...example, components: [] }]);
  assert.deepEqual(removed, []);
  assert.deepEqual(updated, []);
  assert.ok(accessory.getService(hap.Service.HumiditySensor));
});
