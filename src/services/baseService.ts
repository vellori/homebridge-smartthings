import { PlatformAccessory, Logger, Service, WithUUID, Perms } from 'homebridge';
import { ShortEvent } from '../webhook/subscriptionHandler';
import { MultiServiceAccessory } from '../multiServiceAccessory';
//import { BasePlatformAccessory } from '../basePlatformAccessory';
import { IKHomeBridgeHomebridgePlatform } from '../platform';

export class BaseService {
  protected accessory: PlatformAccessory;
  protected log: Logger;
  protected platform: IKHomeBridgeHomebridgePlatform;
  protected name = '';
  protected deviceStatus;
  protected multiServiceAccessory: MultiServiceAccessory;
  protected service: Service;
  public componentId: string;
  public capabilities: string[];

  constructor(platform: IKHomeBridgeHomebridgePlatform,
    accessory: PlatformAccessory,
    componentId: string,
    capabilities: string[],
    multiServiceAccessory: MultiServiceAccessory,
    name: string, deviceStatus) {

    this.capabilities = capabilities;
    this.accessory = accessory;
    // this.service = this.accessory.getService(platform.Service.MotionSensor) || this.accessory.addService(platform.Service.MotionSensor);
    this.platform = platform;
    this.log = platform.log;
    this.multiServiceAccessory = multiServiceAccessory;
    this.name = name;
    this.deviceStatus = deviceStatus;
    this.service = new platform.Service.Switch;  // Placeholder
    this.componentId = componentId;
  }

  protected findCapability(capabilityToFind: string): boolean {
    let component;
    component = this.accessory.context.device.components.find(c => c.id === 'main');
    if (component === undefined) {
      component = this.accessory.context.device.components[0];
    }

    return component.capabilities.find(c => c.id === capabilityToFind);
  }

  protected setServiceType(serviceType: WithUUID<typeof Service>) {
    if (this.componentId === 'main') {
      this.service = this.accessory.getService(serviceType) ||
        this.accessory.addService(serviceType as unknown as Service);
    } else {
      this.log.debug(`Adding service to alternate component: ${this.componentId}`);
      this.service = this.accessory.getService(`${serviceType.name}-${this.componentId}`) ||
        this.accessory.addService(serviceType, `${serviceType.name}-${this.componentId}`, `${serviceType.name}-${this.componentId}`);
    }

    this.multiServiceAccessory.trackService(this.service);
    this.service.setCharacteristic(this.platform.Characteristic.Name, this.accessory.context.device.label);
  }

  protected async getStatus(): Promise<boolean> {
    // if you need to return an error to show the device as "Not Responding" in the Home app:
    // throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    // this.log.debug('Received getMotion() event for ' + this.name);

    return new Promise((resolve) => {
      if (!this.multiServiceAccessory.isOnline()) {
        this.log.debug(`${this.name} is offline`);
        resolve(false);
        return;
      }
      this.multiServiceAccessory.refreshStatus()
        .then(success => {
          if (!success) {
            resolve(false);
          } else {
            resolve(true);
          }
        })
        .catch(error => {
          this.log.warn(`Could not refresh ${this.name}: ${error}`);
          resolve(false);
        });
    });
  }

  public processEvent(event: ShortEvent) {
    this.log.debug(`${this.name} Received event with value ${event.value} - not implemented yet`);
  }

  public async publishState(): Promise<void> {
    await Promise.all(this.service.characteristics.map(async characteristic => {
      if (!characteristic.props.perms.includes(Perms.PAIRED_READ) ||
        characteristic.UUID === this.platform.Characteristic.ProgrammableSwitchEvent.UUID) {
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        const value = await Promise.race([
          characteristic.handleGetRequest(),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), 2000);
          }),
        ]);
        if (value !== null && value !== undefined) {
          characteristic.updateValue(value);
        }
      } catch {
        this.log.debug('Could not publish a cached SmartThings characteristic');
      } finally {
        clearTimeout(timer);
      }
    }));
  }
}
