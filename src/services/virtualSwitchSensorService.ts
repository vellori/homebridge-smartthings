import { PlatformAccessory } from 'homebridge';
import { IKHomeBridgeHomebridgePlatform } from '../platform';
import { MultiServiceAccessory } from '../multiServiceAccessory';
import { SensorService } from './sensorService';
import { ShortEvent } from '../webhook/subscriptionHandler';

export class VirtualSwitchSensorService extends SensorService {
  constructor(platform: IKHomeBridgeHomebridgePlatform, accessory: PlatformAccessory, componentId: string, capabilities: string[],
    owner: MultiServiceAccessory, name: string, deviceStatus) {
    super(platform, accessory, componentId, capabilities, owner, name, deviceStatus);
    this.initService(platform.Service.OccupancySensor, platform.Characteristic.OccupancyDetected, status => {
      const value = status.switch?.switch?.value;
      if (value !== 'on' && value !== 'off') {
        throw new Error('Virtual switch state unavailable');
      }
      return value === 'on' ? 1 : 0;
    });
  }

  public processEvent(event: ShortEvent): void {
    if (event.attribute === 'switch' && (event.value === 'on' || event.value === 'off')) {
      this.service.updateCharacteristic(this.platform.Characteristic.OccupancyDetected, event.value === 'on' ? 1 : 0);
    }
  }
}
