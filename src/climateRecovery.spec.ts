import assert = require('node:assert/strict');
import test = require('node:test');
import hap = require('hap-nodejs');
import { MultiServiceAccessory } from './multiServiceAccessory';

function snapshot(value = 21, humidity = 52, timestamp = new Date().toISOString(), unit = 'C') {
  return { data: { components: { main: {
    temperatureMeasurement: { temperature: { value, unit, timestamp } },
    relativeHumidityMeasurement: { humidity: { value: humidity, timestamp } },
  } } } };
}

function fixture(get: () => Promise<any>) {
  const acc: any = new hap.Accessory('Example climate', hap.uuid.generate('test-climate'));
  const capabilities = ['temperatureMeasurement', 'relativeHumidityMeasurement'];
  acc.context = { device: { label: 'Example climate', deviceId: 'test-climate', manufacturerName: 'Example',
    components: [{ id: 'main', capabilities: capabilities.map(id => ({ id })) }] } };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const platform: any = { log, config: {}, api: { hap }, Service: hap.Service, Characteristic: hap.Characteristic,
    smartThingsClient: { get }, usesPushedUpdates: true, eventStateUsable: true, statusCacheMilliseconds: 1800000 };
  const device = new MultiServiceAccessory(platform, acc);
  device.addComponent('main', capabilities);
  const t = acc.getService(hap.Service.TemperatureSensor);
  const h = acc.getService(hap.Service.HumiditySensor);
  const temperature = t.getCharacteristic(hap.Characteristic.CurrentTemperature);
  const humidity = h.getCharacteristic(hap.Characteristic.CurrentRelativeHumidity);
  temperature.updateValue(21);
  humidity.updateValue(52);
  const events: number[] = [];
  for (const reading of [temperature, humidity]) {
    reading.on('change', change => {
      if (change.reason === 'event' || change.oldValue !== change.newValue) {
        events.push(change.newValue);
      }
    });
  }
  return { device, temperature, humidity, events, fault: t.getCharacteristic(hap.Characteristic.StatusFault),
    humidityFault: h.getCharacteristic(hap.Characteristic.StatusFault), platform };
}

test('startup and recovery confirm unchanged values once, without extra API calls', async () => {
  let calls = 0;
  const { device, temperature, humidity, events, platform } = fixture(async () => {
    calls++;
    return snapshot();
  });
  await device.reconcileStatus();
  await device.reconcileStatus();
  assert.deepEqual(events, [21, 52]);
  platform.eventStateUsable = false;
  await assert.rejects(temperature.handleGetRequest());
  await assert.rejects(humidity.handleGetRequest());
  platform.eventStateUsable = true;
  await device.reconcileStatus();
  await device.reconcileStatus();
  assert.deepEqual(events, [21, 52, 21, 52]);
  assert.equal(calls, 4);
  device.stop();
});

test('a slow shared HomeKit read publishes on completion even if the sweep skipped it', async () => {
  let finish!: (value: unknown) => void;
  let calls = 0;
  const { device, temperature, humidity, events } = fixture(() => new Promise(resolve => {
    calls++;
    finish = resolve;
  }));
  await Promise.all([assert.rejects(temperature.handleGetRequest()), assert.rejects(humidity.handleGetRequest())]);
  await device.reconcileStatus();
  assert.deepEqual(events, []);
  finish(snapshot());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [21, 52]);
  assert.equal(calls, 1);
  device.stop();
});

test('old readings have independent faults and new events clear them, including genuine zero', async () => {
  const { device, temperature, humidity, fault, humidityFault } = fixture(async () => snapshot(68, 40, '2020-01-01T00:00:00Z', 'F'));
  await device.reconcileStatus();
  assert.equal(temperature.value, 20);
  assert.equal(humidity.value, 40);
  assert.equal(fault.value, 1);
  assert.equal(humidityFault.value, 1);
  device.processEvent({ deviceId: device.id, componentId: 'main', capability: 'temperatureMeasurement',
    attribute: 'temperature', unit: 'C', value: 0, eventTime: Date.now() });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(temperature.value, 0);
  assert.equal(fault.value, 0);
  assert.equal(humidityFault.value, 1);
  device.stop();
});

test('an offline event survives a stored snapshot and invalid samples never become zero', async () => {
  let data = snapshot();
  const { device, temperature, fault, events } = fixture(async () => data);
  device.updateHealth('OFFLINE');
  await device.reconcileStatus();
  assert.equal(fault.value, 1);
  assert.deepEqual(events, []);
  await assert.rejects(temperature.handleGetRequest());
  device.updateHealth('ONLINE');
  data = snapshot(NaN);
  await device.reconcileStatus();
  assert.equal(temperature.value, 21);
  assert.equal(fault.value, 1);
  data = snapshot();
  await device.reconcileStatus();
  assert.equal(fault.value, 0);
  assert.deepEqual(events, [52, 21]);
  device.stop();
});

test('a newer measurement recovers after a missed online event without clearing other faults', async () => {
  const { device, fault, humidityFault } = fixture(async () => snapshot(21, 52, '2020-01-01T00:00:00Z'));
  device.updateHealth('OFFLINE', Date.now() - 1000);
  await device.reconcileStatus();
  assert.equal(fault.value, 1);
  device.processEvent({ deviceId: device.id, componentId: 'main', capability: 'temperatureMeasurement',
    attribute: 'temperature', unit: 'C', value: 13, eventTime: Date.now() });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fault.value, 0);
  assert.equal(humidityFault.value, 1);
  device.stop();
});
