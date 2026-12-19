import { CharacteristicValue } from 'homebridge';
import { SensorService } from './sensorService';

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// A HomeKit inventory read can substitute zero on failure without changing the
// characteristic's cached value. A normal update of the same value is then silent.
export abstract class ClimateSensorService extends SensorService {
  private needsConfirmation = true;
  private offlineSince?: number;
  protected abstract readonly measurement: [string, string];

  protected enableFaultReporting(): void {
    if (this.platform.usesPushedUpdates) {
      this.service.getCharacteristic(this.platform.Characteristic.StatusFault);
    }
  }

  public setOffline(offline: boolean, time: number): void {
    this.offlineSince = offline ? time : undefined;
    if (offline) {
      this.markUnavailable();
    }
  }

  private markUnavailable(): void {
    this.needsConfirmation = true;
    const fault = this.platform.Characteristic.StatusFault;
    this.service.updateCharacteristic(fault, fault.GENERAL_FAULT);
  }

  async getSensorState(): Promise<CharacteristicValue> {
    if (!this.platform.usesPushedUpdates) {
      return super.getSensorState();
    }
    const hap = this.platform.api.hap;
    if (!this.platform.eventStateUsable || !await this.getStatus()) {
      this.markUnavailable();
      throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    const [capability, attribute] = this.measurement;
    const sample = this.deviceStatus.status[capability]?.[attribute];
    const time = Date.parse(sample?.timestamp);
    if (this.offlineSince !== undefined) {
      // A cached status can still be fetched after an offline event. Only
      // a newer reading (or an online event) establishes recovery.
      if (!Number.isFinite(time) || time <= this.offlineSince) {
        this.markUnavailable();
        throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
      this.offlineSince = undefined;
    }
    if (!Number.isFinite(sample?.value) ||
      (attribute === 'temperature' && !['C', 'F'].includes(sample.unit)) ||
      (attribute === 'humidity' && (sample.value < 0 || sample.value > 100))) {
      this.markUnavailable();
      throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    const stale = Number.isFinite(time) && Date.now() - time > STALE_AFTER_MS;
    const fault = this.platform.Characteristic.StatusFault;
    this.service.updateCharacteristic(fault, stale ? fault.GENERAL_FAULT : fault.NO_FAULT);
    return this.statusTranslation(this.deviceStatus.status)!;
  }

  public async publishState(): Promise<void> {
    if (!this.platform.usesPushedUpdates) {
      return super.publishState();
    }
    try {
      const value = await this.getSensorState();
      const reading = this.service.getCharacteristic(this.characteristic!);
      if (this.needsConfirmation) {
        reading.sendEventNotification(value);
        this.needsConfirmation = false;
      } else {
        reading.updateValue(value);
      }
    } catch {
      this.markUnavailable();
    }
  }
}
