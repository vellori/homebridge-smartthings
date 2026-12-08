import assert = require('node:assert/strict');
import test = require('node:test');
import { MultiServiceAccessory } from './multiServiceAccessory';

import hap = require('hap-nodejs');

function fixture(get: () => Promise<any>) {
  const accessory: any = new hap.Accessory('Example device', hap.uuid.generate('example-device'));
  accessory.context = { device: { label: 'Example device', deviceId: 'example-device', manufacturerName: 'Example',
    components: [{ id: 'main', capabilities: ['switch', 'switchLevel', 'temperatureMeasurement', 'button'].map(id => ({ id })) }] } };
  const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  const platform: any = { log, config: {}, api: { hap }, Service: hap.Service, Characteristic: hap.Characteristic,
    smartThingsClient: { get }, usesPushedUpdates: true, eventStateUsable: true, statusCacheMilliseconds: 1800000 };
  const device = new MultiServiceAccessory(platform, accessory);
  device.addComponent('main', ['switch', 'switchLevel', 'temperatureMeasurement', 'button']);
  return { device, accessory };
}

function snapshot(level = 75) {
  return { data: { components: { main: { switch: { switch: { value: 'on' } },
    switchLevel: { level: { value: level } }, temperatureMeasurement: { temperature: { value: 21, unit: 'C' } },
    button: { button: { value: 'pushed' } } } } } };
}

test('pushed state updates HomeKit from its cache without polling or replaying snapshot button presses', async () => {
  let reads = 0;
  const { device, accessory } = fixture(async () => {
 reads++; return snapshot();
});
  let presses = 0;
  const button = accessory.getService(hap.Service.StatelessProgrammableSwitch)
    .getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent);
  button.on('change', () => presses++);
  await device.reconcileStatus();
  assert.equal(presses, 0);
  assert.equal(accessory.getService(hap.Service.Lightbulb).getCharacteristic(hap.Characteristic.Brightness).value, 75);
  device.processEvent({ deviceId: device.id, componentId: 'main', capability: 'switchLevel', attribute: 'level',
    value: 23, eventTime: 200, eventId: 'example-new' });
  device.processEvent({ deviceId: device.id, componentId: 'main', capability: 'switchLevel', attribute: 'level',
    value: 99, eventTime: 100, eventId: 'example-old' });
  device.processEvent({ deviceId: device.id, componentId: 'main', capability: 'temperatureMeasurement', attribute: 'temperature',
    value: 22, unit: 'C', eventTime: 200 });
  const press = { deviceId: device.id, componentId: 'main', capability: 'button', attribute: 'button',
    value: 'pushed', eventTime: 200, eventId: 'example-press' };
  device.processEvent(press);
  device.processEvent(press);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(presses, 1);
  assert.equal(accessory.getService(hap.Service.Lightbulb).getCharacteristic(hap.Characteristic.Brightness).value, 23);
  assert.equal(accessory.getService(hap.Service.TemperatureSensor).getCharacteristic(hap.Characteristic.CurrentTemperature).value, 22);
  device.stop();
});

test('a REST snapshot in flight cannot overwrite a newer pushed attribute', async () => {
  let finish!: (value: any) => void;
  const { device, accessory } = fixture(() => new Promise(resolve => {
 finish = resolve;
}));
  const pending = device.reconcileStatus();
  await new Promise(resolve => setImmediate(resolve));
  device.processEvent({ deviceId: device.id, componentId: 'main', capability: 'switchLevel', attribute: 'level',
    value: 23, eventTime: 200, eventId: 'example-current' });
  finish(snapshot(10));
  await pending;
  assert.equal(accessory.getService(hap.Service.Lightbulb).getCharacteristic(hap.Characteristic.Brightness).value, 23);
  device.stop();
});
