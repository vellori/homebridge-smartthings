import { PlatformAccessory, Characteristic, CharacteristicValue, Service, WithUUID, Logger, API } from 'homebridge';
import axios = require('axios');
import { IKHomeBridgeHomebridgePlatform } from './platform';
import { BaseService } from './services/baseService';
// import { BasePlatformAccessory } from './basePlatformAccessory';
import { MotionService } from './services/motionService';
import { BatteryService } from './services/batteryService';
import { ClimateSensorService } from './services/climateSensorService';
import { TemperatureService } from './services/temperatureService';
import { HumidityService } from './services/humidityService';
import { LightSensorService } from './services/lightSensorService';
import { ContactSensorService } from './services/contactSensorService';
import { LockService } from './services/lockService';
import { DoorService } from './services/doorService';
import { SwitchService } from './services/switchService';
import { VirtualSwitchSensorService } from './services/virtualSwitchSensorService';
import { LightService } from './services/lightService';
import { FanSwitchLevelService } from './services/fanSwitchLevelService';
import { OccupancySensorService } from './services/occupancySensorService';
import { LeakDetectorService } from './services/leakDetector';
import { SmokeDetectorService } from './services/smokeDetector';
import { CarbonMonoxideDetectorService } from './services/carbonMonoxideDetector';
import { ValveService } from './services/valveService';
import { ShortEvent } from './webhook/subscriptionHandler';
import { FanSpeedService } from './services/fanSpeedService';
import { WindowCoveringService } from './services/windowCoveringService';
import { ThermostatService } from './services/thermostatService';
import { StatelessProgrammableSwitchService } from './services/statelessProgrammableSwitchService';
import { AirConditionerService } from './services/airConditionerService';
import { Command } from './services/smartThingsCommand';
import { SmartThingsBackoffError } from './smartThingsClient';

const STATUS_CACHE_MS = 10000;
const HOMEKIT_READ_WAIT_MS = 2000;
// type DeviceStatus = {
//   timestamp: number;
//   //status: Record<string, unknown>;
//   status: any;
// };

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
// export class MultiServiceAccessory extends BasePlatformAccessory {
export class MultiServiceAccessory {
  //  service: Service;
  //capabilities;
  components: {
    componentId: string;
    capabilities: string[];
    status: Record<string, unknown>;
  }[] = [];

  /**
   * These are just used to create a working example
   * You should implement your own code to track the state of your accessory
   */

  private services: BaseService[] = [];
  private readonly activeServices = new Set<Service>();

  public trackService(service: Service): void {
    this.activeServices.add(service);
  }

  public removeUnusedServices(): void {
    if (!this.activeServices.size) {
      return;
    }
    const obsolete = this.accessory.services.filter(service =>
      service.UUID !== this.platform.Service.AccessoryInformation.UUID && !this.activeServices.has(service));
    for (const service of obsolete) {
      this.accessory.removeService(service);
    }
    this.log.info(`Cache refresh removed ${obsolete.length} unused services`);
  }

  // Order of these matters.  Make sure secondary capabilities like 'battery' and 'contactSensor' are at the end.
  private static capabilityMap = {
    'doorControl': DoorService,
    'lock': LockService,
    'switch': SwitchService,
    'windowShadeLevel': WindowCoveringService,
    'windowShade': WindowCoveringService,
    'motionSensor': MotionService,
    'waterSensor': LeakDetectorService,
    'smokeDetector': SmokeDetectorService,
    'carbonMonoxideDetector': CarbonMonoxideDetectorService,
    'presenceSensor': OccupancySensorService,
    'temperatureMeasurement': TemperatureService,
    'relativeHumidityMeasurement': HumidityService,
    'illuminanceMeasurement': LightSensorService,
    'contactSensor': ContactSensorService,
    'button': StatelessProgrammableSwitchService,
    'battery': BatteryService,
    'valve': ValveService,
  };

  // Maps combinations of supported capabilities to a service
  private static comboCapabilityMap = [
    {
      capabilities: [
        'switch',
        'airConditionerMode',
        'airConditionerFanMode',
        'thermostatCoolingSetpoint',
        'temperatureMeasurement',
      ],
      optionalCapabilities: [
        'fanOscillationMode',
        'relativeHumidityMeasurement',
        'custom.airConditionerOptionalMode',
      ],
      service: AirConditionerService,
    },
    {
      capabilities: ['switch', 'fanSpeed', 'switchLevel'],
      service: FanSwitchLevelService,
    },
    {
      capabilities: ['switch', 'fanSpeed'],
      service: FanSpeedService,
    },
    {
      capabilities: ['switch', 'switchLevel'],
      service: LightService,
    },
    {
      capabilities: ['switch', 'colorControl'],
      service: LightService,
    },
    {
      capabilities: ['switch', 'colorTemperature'],
      service: LightService,
    },
    {
      capabilities: ['switch', 'valve'],
      service: ValveService,
    },
    {
      capabilities: ['temperatureMeasurement',
        'thermostatMode',
        'thermostatHeatingSetpoint',
        'thermostatCoolingSetpoint'],
      service: ThermostatService,
    },
    {
      // There is a heater out there that just supports thermostatMode and thermostatHeatingSetpoint
      capabilities: ['temperatureMeasurement',
        'thermostatHeatingSetpoint'],
      service: ThermostatService,
    },
    {
      capabilities: ['windowShade', 'windowShadeLevel'],
      service: WindowCoveringService,
    },
    {
      capabilities: ['windowShade', 'switchLevel'],
      service: WindowCoveringService,
    },
  ];

  protected accessory: PlatformAccessory;
  protected platform: IKHomeBridgeHomebridgePlatform;
  public readonly name: string;
  protected characteristic: typeof Characteristic;
  protected log: Logger;
  protected baseURL: string;
  protected key: string;
  protected axInstance: axios.AxiosInstance;
  protected commandURL: string;
  protected statusURL: string;
  protected healthURL: string;
  protected api: API;
  protected online = true;
  //protected deviceStatus: DeviceStatus = { timestamp: 0, status: undefined };
  protected deviceStatusTimestamp = 0;
  protected failureCount = 0;
  protected giveUpTime = 0;
  protected commandInProgress = false;
  protected lastCommandCompleted = 0;

  protected statusQueryInProgress = false;
  protected healthCheckInProgress = false;
  protected lastStatusResult = true;
  private eventRevision = 0;
  private readonly attributeRevisions = new Map<string, number>();
  private readonly eventTimes = new Map<string, number>();
  private readonly eventIds = new Set<string>();
  private readonly pollingTimers: NodeJS.Timeout[] = [];
  private healthTime = 0;
  private publishingCache = 0;
  private stopped = false;

  get id() {
    return this.accessory.UUID;
  }

  get locationId(): string {
    return this.accessory.context.device.locationId;
  }

  constructor(
    platform: IKHomeBridgeHomebridgePlatform,
    accessory: PlatformAccessory,
    // capabilities,
  ) {

    this.accessory = accessory;
    this.platform = platform;
    this.name = accessory.context.device.label;
    this.log = platform.log;
    this.baseURL = platform.config.BaseURL;
    this.key = platform.config.AccessToken;
    this.api = platform.api;
    this.axInstance = platform.smartThingsClient;

    this.commandURL = 'devices/' + accessory.context.device.deviceId + '/commands';
    this.statusURL = 'devices/' + accessory.context.device.deviceId + '/status';
    this.healthURL = 'devices/' + accessory.context.device.deviceId + '/health';
    this.characteristic = platform.Characteristic;

    // set accessory information
    accessory.getService(platform.Service.AccessoryInformation)!
      .setCharacteristic(platform.Characteristic.Manufacturer, accessory.context.device.manufacturerName)
      .setCharacteristic(platform.Characteristic.Model, 'Default-Model')
      .setCharacteristic(platform.Characteristic.SerialNumber, 'Default-Serial');

    // Begin optimistically online. Status polling establishes availability without issuing
    // a startup health request for every device at once.
  }

  private registerServiceIfMatchesCapabilities(
    componentId: string,
    component: any,
    capabilitiesToCover: string[],
    capabilities: string[],
    optionalCapabilities: string[],
    serviceConstructor: any,
  ): string[] {
    // this.log.debug(`Testing ${serviceConstructor.name} for capabilities ${capabilitiesToCover}`);
    // ignore services which cannot cover all required capabilities
    if (!capabilities.every(e => capabilitiesToCover.includes(e))) {
      // this.log.debug(`Ignoring ${serviceConstructor.name}`);
      return capabilitiesToCover;
    }

    const allCapabilities = capabilities.concat(optionalCapabilities.filter(e => capabilitiesToCover.includes(e)));

    this.log.debug(`Creating instance of ${serviceConstructor.name} for capabilities ${allCapabilities}`);
    const serviceInstance = new serviceConstructor(this.platform, this.accessory, componentId, allCapabilities, this, this.name, component);
    this.services.push(serviceInstance);

    this.log.debug(`Registered ${serviceConstructor.name} for capabilities ${allCapabilities}`);
    // remove covered capabilities and return unused
    return capabilitiesToCover.filter(e => !allCapabilities.includes(e));
  }

  public addComponent(componentId: string, capabilities: string[]) {
    const component = {
      componentId,
      capabilities,
      status: {},
    };
    this.components.push(component);


    const device = this.accessory.context.device;
    const sensorIds = this.platform.config.VirtualSwitchSensors;
    if (componentId === 'main' && device.type === 'VIRTUAL' && device.components.length === 1 &&
        capabilities.includes('switch') && capabilities.every(c => c === 'switch' || c === 'refresh')) {
      const asSensor = Array.isArray(sensorIds) && sensorIds.includes(device.deviceId);
      // Clear the old service on a mapping change without replacing the accessory.
      const previous = this.accessory.getService(asSensor ? this.platform.Service.Switch : this.platform.Service.OccupancySensor);
      if (previous) {
        this.accessory.removeService(previous);
      }
      if (asSensor) {
        this.services.push(new VirtualSwitchSensorService(this.platform, this.accessory, componentId,
          ['switch'], this, this.name, component));
        return;
      }
    }
    let capabilitiesToCover = [...capabilities];

    // Start with comboServices and remove used capabilities to avoid duplicated sensors.
    // For example, there is no need to expose a temperature sensor in case of a thermostat which already exposes that charateristic.
    MultiServiceAccessory.comboCapabilityMap
      .sort((a, b) => a.capabilities.length > b.capabilities.length ? -1 : 1) // services with larger capability set first
      .forEach(entry => {
        capabilitiesToCover = this.registerServiceIfMatchesCapabilities(
          componentId,
          component,
          capabilitiesToCover,
          entry.capabilities,
          entry.optionalCapabilities || [],
          entry.service,
        );
      });

    Object.keys(MultiServiceAccessory.capabilityMap).forEach((capability) => {
      const service = MultiServiceAccessory.capabilityMap[capability];
      capabilitiesToCover = this.registerServiceIfMatchesCapabilities(
        componentId,
        component,
        capabilitiesToCover,
        [capability],
        [],
        service,
      );
    });
  }

  public isOnline(): boolean {
    return this.online;
  }

  // Find return if a capability is supported by the multi-service accessory
  public static capabilitySupported(capability: string): boolean {
    if (Object.keys(MultiServiceAccessory.capabilityMap).find(c => c === capability)) {
      return true;
    } else {
      return false;
    }
  }

  // public async refreshStatus(): Promise<boolean> {
  //   return super.refreshStatus();
  // }

  // Called by subclasses to refresh the status for the device.  Will only refresh if it has been more than
  // 4 seconds since last refresh
  //
  async refreshStatus(): Promise<boolean> {
    this.log.debug(`Refreshing status for ${this.name} - current timestamp is ${this.deviceStatusTimestamp}`);
    if (this.platform.usesPushedUpdates && this.publishingCache > 0) {
      return true;
    }
    if (this.platform.usesPushedUpdates && !this.platform.eventStateUsable) {
      return false;
    }
    if (Date.now() - this.deviceStatusTimestamp <= (this.platform.statusCacheMilliseconds || STATUS_CACHE_MS)) {
      return this.lastStatusResult;
    }

    if (!this.statusQueryInProgress) {
      this.statusQueryInProgress = true;
      // A read may time out before its shared request finishes. Reconciliation
      // skips in-flight requests, so publish the completed climate sample here too.
      void this.performStatusRefresh().then(async () => {
        if (!this.stopped && this.platform.usesPushedUpdates && this.lastStatusResult) {
          await this.publishCachedState(true);
        }
      }).catch(() => this.log.debug('Could not publish a completed climate read'));
    } else {
      this.log.debug(`Status query already in progress for ${this.name}. Waiting briefly...`);
    }

    const completed = await this.waitFor(() => !this.statusQueryInProgress, HOMEKIT_READ_WAIT_MS);
    return completed ? this.lastStatusResult : false;
  }

  private async performStatusRefresh(): Promise<void> {
    try {
      if (!await this.waitFor(() => !this.commandInProgress)) {
        this.log.warn(`Timed out waiting to refresh ${this.name}`);
        this.lastStatusResult = false;
        return;
      }

      this.log.debug(`Calling SmartThings to get an update for ${this.name}`);
      const revision = this.eventRevision;
      const res = await this.axInstance.get(this.statusURL);
      const componentsStatus = res.data.components;
      let receivedStatus = false;
      this.components.forEach(component => {
        if (componentsStatus?.[component.componentId] !== undefined) {
          const snapshot = componentsStatus[component.componentId];
          if (this.platform.usesPushedUpdates) {
            for (const capability of Object.keys(snapshot)) {
              if (!component.capabilities.includes(capability)) {
                continue;
              }
              const status = component.status[capability] as Record<string, unknown> || {};
              for (const attribute of Object.keys(snapshot[capability])) {
                if (['__proto__', 'constructor', 'prototype'].includes(attribute)) {
                  continue;
                }
                const key = `${component.componentId}/${capability}/${attribute}`;
                if ((this.attributeRevisions.get(key) || 0) <= revision) {
                  status[attribute] = snapshot[capability][attribute];
                  const time = Date.parse(snapshot[capability][attribute]?.timestamp);
                  if (Number.isFinite(time)) {
                    this.eventTimes.set(key, Math.max(time, this.eventTimes.get(key) || 0));
                  }
                }
              }
              component.status[capability] = status;
            }
          } else {
            component.status = snapshot;
          }
          receivedStatus = true;
          this.log.debug(`Updated status for ${this.name}-${component.componentId}: ${JSON.stringify(component.status)}`);
        } else {
          this.log.error(`Failed to get status for ${this.name}-${component.componentId}`);
        }
      });

      if (!receivedStatus) {
        this.lastStatusResult = false;
        return;
      }
      this.deviceStatusTimestamp = Date.now();
      this.failureCount = 0;
      this.online = true;
      this.lastStatusResult = true;
    } catch (error) {
      if (error instanceof SmartThingsBackoffError) {
        this.log.debug(`Status refresh deferred for ${this.name}: ${error.message}`);
      } else {
        this.recordStatusFailure(error);
      }
      this.lastStatusResult = false;
    } finally {
      this.statusQueryInProgress = false;
    }
  }

  private recordStatusFailure(error: unknown): void {
    const authorizationFailure = axios.default.isAxiosError(error) &&
      (error.response?.status === 401 || error.response?.status === 403);
    this.failureCount = authorizationFailure ? 5 : this.failureCount + 1;
    this.log.error(`Failed to request status from ${this.name}: ${error}. This is failure number ${this.failureCount}`);
    if (this.failureCount >= 5 && this.online) {
      this.log.error(`Exceeded allowed failures for ${this.name}. Device is offline`);
      this.giveUpTime = Date.now();
      this.online = false;
    }
  }

  public forceNextStatusRefresh() {
    this.deviceStatusTimestamp = 0;
  }

  public async reconcileStatus(): Promise<void> {
    if (!this.stopped && !this.statusQueryInProgress) {
      this.statusQueryInProgress = true;
      await this.performStatusRefresh();
      if (this.lastStatusResult) {
        await this.publishCachedState();
      }
    }
  }

  public updateHealth(state: string, time = Date.now()): void {
    if (!['ONLINE', 'OFFLINE'].includes(state) || time < this.healthTime) {
      return;
    }
    this.healthTime = time;
    this.online = state === 'ONLINE';
    for (const service of this.services) {
      if (service instanceof ClimateSensorService) {
        service.setOffline(!this.online, time);
      }
    }
    if (this.online) {
      this.failureCount = 0;
    }
  }

  public stop(): void {
    this.stopped = true;
    this.pollingTimers.forEach(timer => clearInterval(timer));
  }

  private async publishCachedState(climateOnly = false): Promise<void> {
    this.publishingCache++;
    try {
      const services = climateOnly ? this.services.filter(s => s instanceof ClimateSensorService) : this.services;
      await Promise.all(services.map(service => service.publishState()));
    } finally {
      this.publishingCache--;
    }
  }


  // public startPollingState(pollSeconds: number, getValue: () => Promise<CharacteristicValue>, service: Service,
  //   chracteristic: WithUUID<new () => Characteristic>, targetStateCharacteristic?: WithUUID<new () => Characteristic>,
  //   getTargetState?: () => Promise<CharacteristicValue>) {
  //   return super.startPollingState(pollSeconds, getValue, service, chracteristic, targetStateCharacteristic, getTargetState);
  // }

  startPollingState(pollSeconds: number, getValue: () => Promise<CharacteristicValue>, service: Service,
    chracteristic: WithUUID<new () => Characteristic>, targetStateCharacteristic?: WithUUID<new () => Characteristic>,
    getTargetState?: () => Promise<CharacteristicValue>): NodeJS.Timeout | void {

    if (this.platform.usesPushedUpdates) {
      return;
    }

    if (this.platform.config.WebhookToken && this.platform.config.WebhookToken !== '') {
      return;  // Don't poll if we have a webhook token
    }

    if (pollSeconds > 0) {
      const timer = setInterval(() => {
        // If we are in the middle of a commmand call, or it hasn't been at least 10 seconds, we don't want to poll.
        if (this.commandInProgress || Date.now() - this.lastCommandCompleted < 20 * 1000) {
          // Skip polling until command is complete
          this.log.debug(`Command in progress, skipping polling for ${this.name}`);
          return;
        }
        if (this.online) {
          this.log.debug(`${this.name} polling...`);
          // this.commandInProgress = true;
          getValue().then((v) => {
            service.updateCharacteristic(chracteristic, v);
            this.log.debug(`${this.name} value updated.`);
          }).catch(() => {  // If we get an error, ignore
            this.log.warn(`Poll failure on ${this.name}`);
            return;
          });
          // Update target if we have to
          if (targetStateCharacteristic && getTargetState) {
            //service.updateCharacteristic(targetStateCharacteristic, getTargetState());
            getTargetState()
              .then(value => service.updateCharacteristic(targetStateCharacteristic, value))
              .catch(() => this.log.warn(`Poll failure on target state for ${this.name}`));
          }
        } else {
          // If we failed this accessory due to errors. Reset the failure count and online status after 10 minutes.
          if (!this.healthCheckInProgress && this.giveUpTime > 0 && (Date.now() - this.giveUpTime > (10 * 60 * 1000))) {
            this.healthCheckInProgress = true;
            this.axInstance.get(this.healthURL)
              .then(res => {
                if (res.data.state === 'ONLINE') {
                  this.online = true;
                  this.giveUpTime = 0;
                  this.failureCount = 0;
                }
              })
              .catch(error => {
                if (error instanceof SmartThingsBackoffError) {
                  this.log.debug(`Health recheck deferred for ${this.name}: ${error.message}`);
                } else {
                  this.log.warn(`Could not recheck health for ${this.name}: ${error}`);
                }
              })
              .finally(() => this.healthCheckInProgress = false);
          }
        }
      }, pollSeconds * 1000 + Math.floor(Math.random() * pollSeconds * 1000));
      this.pollingTimers.push(timer);
      return timer;
    }
  }

  async sendCommand(capability: string, command: string, args?: unknown[]): Promise<boolean> {
    const cmd = new Command(capability, command, args);
    return this.sendCommands([cmd]);
  }

  async sendCommands(commands: Command[]): Promise<boolean> {
    const commandBody = JSON.stringify({ commands: commands });
    if (!await this.waitFor(() => !this.commandInProgress)) {
      this.log.error(`Timed out waiting to send a command to ${this.name}`);
      return false;
    }

    this.commandInProgress = true;
    try {
      await this.axInstance.post(this.commandURL, commandBody);
      this.log.debug(`${JSON.stringify(commands)} successful for ${this.name}`);
      this.deviceStatusTimestamp = 0;
      return true;
    } catch (error) {
      this.log.error(`${JSON.stringify(commands)} failed for ${this.name}: ${error}`);
      return false;
    } finally {
      this.commandInProgress = false;
      this.lastCommandCompleted = Date.now();
      if (this.platform.usesPushedUpdates) {
        // One read checks a command's actual result if the expected pushed update was lost. Never replay the command.
        setTimeout(() => {
          void this.reconcileStatus();
        }, 2000).unref();
      }
    }
  }

  // Wait for the condition to be true.  Will check every 500 ms
  private async waitFor(condition: () => boolean, timeoutMs = 15000): Promise<boolean> {
    if (condition()) {
      return true;
    }

    this.log.debug(`${this.name} command or request is waiting...`);
    return new Promise(resolve => {
      const started = Date.now();
      const interval = setInterval(() => {
        if (condition()) {
          this.log.debug(`${this.name} command or request is proceeding.`);
          clearInterval(interval);
          resolve(true);
        } else if (Date.now() - started >= timeoutMs) {
          clearInterval(interval);
          resolve(false);
        }
      }, 250);
    });
  }

  public processEvent(event: ShortEvent): void {
    this.log.debug(`Received events for ${this.name}`);

    const component = this.components.find(item => item.componentId === event.componentId);
    if (!component || !component.capabilities.includes(event.capability) || !event.attribute ||
      ['__proto__', 'constructor', 'prototype'].includes(event.attribute)) {
      return;
    }
    const key = `${event.componentId}/${event.capability}/${event.attribute}`;
    if ((event.eventId && this.eventIds.has(event.eventId)) ||
      (Number.isFinite(event.eventTime) && event.eventTime! < (this.eventTimes.get(key) || 0))) {
      return;
    }
    if (event.eventId) {
      this.eventIds.add(event.eventId);
      if (this.eventIds.size > 2000) {
        this.eventIds.delete(this.eventIds.values().next().value!);
      }
    }
    if (Number.isFinite(event.eventTime)) {
      this.eventTimes.set(key, event.eventTime!);
    }
    this.attributeRevisions.set(key, ++this.eventRevision);
    const status = component.status[event.capability] as Record<string, unknown> || {};
    const previous = status[event.attribute] as Record<string, unknown> || {};
    status[event.attribute] = { ...previous, value: event.value, ...(event.unit ? { unit: event.unit } : {}) };
    if (this.platform.usesPushedUpdates && ['temperatureMeasurement', 'relativeHumidityMeasurement'].includes(event.capability)) {
      const time = new Date(event.eventTime ?? Date.now());
      if (Number.isFinite(time.getTime())) {
        (status[event.attribute] as Record<string, unknown>).timestamp = time.toISOString();
      }
    }
    component.status[event.capability] = status;

    if (this.platform.usesPushedUpdates && event.capability !== 'button') {
      // Use the same translators as HomeKit reads, including unit conversion and combined thermostat services.
      if (this.deviceStatusTimestamp > 0) {
        void this.publishCachedState();
      }
      return;
    }

    const service = this.services.find(s => s.componentId === event.componentId && s.capabilities.find(c => c === event.capability));

    if (service) {
      this.log.debug(`Event for ${this.name}:${event.componentId} - ${event.value}`);
      try {
        service.processEvent(event);
      } catch {
        this.log.debug('Could not publish a SmartThings event. The next reconciliation will refresh its state');
      }
    }

  }

}
