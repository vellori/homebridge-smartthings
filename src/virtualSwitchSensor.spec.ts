import assert = require('node:assert/strict');
import test = require('node:test');
import hap = require('hap-nodejs');
import { MultiServiceAccessory } from './multiServiceAccessory';

function setup(ids: unknown, type = 'VIRTUAL', existing?: any) {
  const acc: any = existing || new hap.Accessory('Sensor example', hap.uuid.generate('sensor-example'));
  const capabilities = ['switch', 'refresh'];
  acc.context = { device: { label: 'Sensor example', deviceId: 'sample', manufacturerName: 'Example', type,
    components: [{ id: 'main', capabilities: capabilities.map(id => ({ id })) }] } };
  const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  const platform: any = { log, config: { VirtualSwitchSensors: ids }, api: { hap }, Service: hap.Service,
    Characteristic: hap.Characteristic, usesPushedUpdates: true, eventStateUsable: true, statusCacheMilliseconds: 1800000,
    smartThingsClient: { get: async () => ({ data: { components: { main: { switch: { switch: { value: 'off' } } } } } }) } };
  const device = new MultiServiceAccessory(platform, acc);
  device.addComponent('main', capabilities);
  return { device, acc };
}

test('an opted-in virtual switch reports a read-only snapshot and follows pushed updates', async () => {
  const { device, acc } = setup(['sample']);
  assert.equal(acc.getService(hap.Service.Switch), undefined);
  const characteristic = acc.getService(hap.Service.OccupancySensor).getCharacteristic(hap.Characteristic.OccupancyDetected);
  assert.ok(!characteristic.props.perms.includes('pw'));
  await device.reconcileStatus();
  assert.equal(characteristic.value, 0);
  const send = (value: string, eventTime: number) => device.processEvent({ deviceId: device.id, componentId: 'main',
    capability: 'switch', attribute: 'switch', value, eventTime });
  send('on', 20);
  send('off', 10);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(characteristic.value, 1);
  send('off', 30);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(characteristic.value, 0);
  device.stop();
});

test('only explicit virtual device IDs opt in and cached accessories return to normal after opt out', () => {
  for (const [ids, type] of [[undefined, 'VIRTUAL'], [['other'], 'VIRTUAL'], [['sample'], 'ZIGBEE']] as const) {
    const { device, acc } = setup(ids, type);
    assert.ok(acc.getService(hap.Service.Switch));
    assert.equal(acc.getService(hap.Service.OccupancySensor), undefined);
    device.stop();
  }
  const original = setup([]);
  original.device.stop();
  const mapped = setup(['sample'], 'VIRTUAL', original.acc);
  assert.equal(mapped.acc.getService(hap.Service.Switch), undefined);
  assert.ok(mapped.acc.getService(hap.Service.OccupancySensor));
  mapped.device.stop();
  const reverted = setup([], 'VIRTUAL', mapped.acc);
  assert.ok(reverted.acc.getService(hap.Service.Switch));
  assert.equal(reverted.acc.getService(hap.Service.OccupancySensor), undefined);
  reverted.device.stop();
});
