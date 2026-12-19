import { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import axios = require('axios');
//import { BasePlatformAccessory } from './basePlatformAccessory';
import { MultiServiceAccessory } from './multiServiceAccessory';
import { SubscriptionHandler } from './webhook/subscriptionHandler';
import { findMatchingDeviceIgnoreRule } from './deviceFilter';
import { createSmartThingsClient, isTransientNetworkError } from './smartThingsClient';
import { wait } from './keyValues';
import { OAuthTokenManager } from './oauth';
import { SmartThingsEvent, SmartThingsEventStream } from './sse';

/**
 * HomebridgePlatform
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */
export class IKHomeBridgeHomebridgePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];

  private locationIDsToIgnore: string[] = [];
  private excludedIds = new Set<string>();

  public readonly smartThingsClient: axios.AxiosInstance;

  private accessoryObjects: MultiServiceAccessory[] = [];
  private subscriptionHandler: SubscriptionHandler | undefined = undefined;
  private readonly oauth?: OAuthTokenManager;
  private eventStream?: SmartThingsEventStream;
  private eventConnectedAt = 0;
  private eventDisconnectedAt = Date.now();
  private reconcileTimer?: NodeJS.Timeout;
  private reconcilePending = false;
  private lastReconnectReconcile = 0;
  private stopping = false;

  get usesPushedUpdates(): boolean {
    return !!this.oauth;
  }

  get statusCacheMilliseconds(): number {
    return this.oauth ? 30 * 60 * 1000 : 10000;
  }

  get eventStateUsable(): boolean {
    return !this.oauth || this.eventConnectedAt > 0 || Date.now() - this.eventDisconnectedAt < 120000;
  }

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    if (config.OAuthCredentialsFile && config.WebhookToken) {
      throw new Error('Choose OAuth pushed updates or the legacy webhook service, not both');
    }
    this.oauth = config.OAuthCredentialsFile ? new OAuthTokenManager(config.OAuthCredentialsFile) : undefined;
    this.smartThingsClient = createSmartThingsClient(this.config, this.log, this.oauth);
    this.api.on('shutdown', async () => {
      this.stopping = true;
      clearInterval(this.reconcileTimer);
      this.subscriptionHandler?.stopService();
      this.accessoryObjects.forEach(accessory => accessory.stop());
      await this.eventStream?.stop();
      this.oauth?.stop();
    });
    this.log.debug('Finished initializing platform:', this.config.name);

    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.

    this.api.on('didFinishLaunching', async () => {
      log.debug('Executed didFinishLaunching callback');
      // run the method to discover / register your devices as accessories

      // If locations or rooms to ignore are configured, then
      // load request those from Smartthings to build the id lists.

      if (this.config.IgnoreLocations) {
        await this.getLocationsToIgnore();
      }


      this.getOnlineDevicesWithRetry().then((devices) => {
        if (this.config.UnregisterAll) {
          this.unregisterDevices(devices, true);
        } else if (this.oauth) {
          this.removeExcludedAccessories(devices);
        }
        this.discoverDevices(devices);
        if (!this.oauth) {
          this.unregisterDevices(devices);
        } else {
          // OAuth grants can return a subset. Never delete cached HomeKit accessories based on a partial grant.
          const missing = this.accessories.filter(accessory => !devices.some(device => device['deviceId'] === accessory.UUID));
          if (missing.length) {
            this.log.warn(`${missing.length} cached accessories are outside this OAuth grant and were retained. Check selected devices`);
          }
          this.startPushedUpdates();
        }
        // Start subscription service if we have a webhook token
        if (config.WebhookToken && config.WebhookToken !== '') {
          this.subscriptionHandler = new SubscriptionHandler(this, this.accessoryObjects);
          void this.subscriptionHandler.startService().catch(() => this.log.error('Legacy subscription service stopped'));
        }

      }).catch(reason => {
        this.log.error(`Could not load devices from Smartthings: ${reason}.  Check your configuration`);
      });
    });
  }

  private startPushedUpdates(): void {
    const locationIds = [...new Set(this.accessoryObjects.map(accessory => accessory.locationId).filter(Boolean))];
    if (this.accessoryObjects.length && !locationIds.length) {
      this.log.error('No locations were returned for the selected devices. Check the OAuth account grant');
      return;
    }
    this.eventStream = new SmartThingsEventStream(this.smartThingsClient, this.accessoryObjects.map(accessory => accessory.id),
      this.log, event => this.receiveEvent(event), connected => {
        if (connected) {
          this.eventConnectedAt = Date.now();
          // Coalesce reconnect reconciliations. A periodic pass also catches missed events.
          if (Date.now() - this.lastReconnectReconcile > 5 * 60 * 1000) {
            this.lastReconnectReconcile = Date.now();
            void this.reconcile();
          }
        } else {
          if (this.eventConnectedAt) {
            this.eventDisconnectedAt = Date.now();
          }
          this.eventConnectedAt = 0;
        }
      }, locationIds);
    void this.eventStream.start().catch(() => this.log.error('SmartThings event connection stopped. Check account setup'));
    this.reconcileTimer = setInterval(() => {
      void this.reconcile();
    }, 30 * 60 * 1000);
  }

  private async reconcile(): Promise<void> {
    if (this.reconcilePending || this.stopping) {
      return;
    }
    this.reconcilePending = true;
    try {
      for (const accessory of this.accessoryObjects) {
        if (this.stopping) {
          break;
        }
        await accessory.reconcileStatus();
        await wait(0.5);
      }
    } finally {
      this.reconcilePending = false;
    }
  }

  private receiveEvent(event: SmartThingsEvent): void {
    if (event.eventType === 'DEVICE_EVENT' && event.deviceEvent) {
      const device = this.accessoryObjects.find(accessory => accessory.id === event.deviceEvent!.deviceId);
      device?.processEvent({ ...event.deviceEvent, eventTime: event.eventTime });
    } else if (event.eventType === 'DEVICE_HEALTH_EVENT' && event.deviceHealthEvent) {
      const health = event.deviceHealthEvent;
      this.accessoryObjects.find(accessory => accessory.id === health.deviceId)
        ?.updateHealth(health.state || health.status || '', event.eventTime);
    }
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to setup event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);

    // add the restored accessory to the accessories cache so we can track if it has already been registered
    this.accessories.push(accessory);
  }

  getLocationsToIgnore(): Promise<boolean> {
    this.log.info('Loading locations for exclusion');
    return new Promise((resolve) => {
      this.smartThingsClient.get('locations').then(res => {
        res.data.items.forEach(location => {
          if (this.config.IgnoreLocations.find(l => l.toLowerCase() === location.name.toLowerCase())) {
            this.locationIDsToIgnore.push(location.locationId);
          }
        });
        this.log.info(`Found ${this.locationIDsToIgnore.length} locations to ignore`);
        resolve(true);
      }).catch(reason => {
        this.log.error('Could not load locations: ' + reason + '. You must have r:locations permissions set on the token');
        resolve(true);
      });
    });
  }

  async getOnlineDevices(): Promise<Array<object>> {
    this.log.debug('Discovering devices...');
    const devices: Array<object> = [];
    const excluded = new Set<string>();
    const visitedPages = new Set<string>();
    let nextPage: string | undefined = 'devices';

    try {
      while (nextPage && !visitedPages.has(nextPage)) {
        visitedPages.add(nextPage);
        const res = await this.smartThingsClient.get(nextPage);
        res.data.items.forEach((device) => {
          if (this.config.LogDeviceData) {
            this.log.info(`SMARTTHINGS DEVICE DATA: ${JSON.stringify(device)}`);
          }

          device.label ||= 'Missing Name';
          if (this.ignoredName(device.label) || findMatchingDeviceIgnoreRule(device, this.config.IgnoreDeviceRules) ||
            this.locationIDsToIgnore.includes(device.locationId)) {
            excluded.add(device.deviceId);
            this.log.info(`Ignoring ${device.label} by configured exclusion`);
          } else {
            devices.push(device);
          }
        });
        nextPage = res.data._links?.next?.href;
      }
      this.excludedIds = excluded;
      this.log.debug(`Stored ${devices.length} devices from ${visitedPages.size} page(s).`);
      return devices;
    } catch (error) {
      this.log.error('Error getting devices from Smartthings: ' + error);
      throw error;
    }
  }

  private async getOnlineDevicesWithRetry(): Promise<Array<object>> {
    const attempts = 5;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.getOnlineDevices();
      } catch (error) {
        if (!isTransientNetworkError(error) || attempt === attempts) {
          throw error;
        }
        const delaySeconds = Math.pow(2, attempt);
        this.log.warn(`Device discovery failed temporarily; retrying in ${delaySeconds} seconds (${attempt}/${attempts})`);
        await wait(delaySeconds);
      }
    }
    return [];
  }

  private ignoredName(label: string): boolean {
    const names = this.config.IgnoreDevices;
    return typeof label === 'string' && !!label && Array.isArray(names) &&
      names.some(name => typeof name === 'string' && name.toLowerCase() === label.toLowerCase());
  }

  // Live metadata wins over the cached name. A partial OAuth inventory is
  // never a deletion request. For missing devices require an explicit match.
  private removeExcludedAccessories(devices: object[]): void {
    const visible = new Set(devices.map(device => device['deviceId']));
    const rules = this.config.IgnoreDeviceRules;
    this.unregister(this.accessories.filter(accessory => {
      if (visible.has(accessory.UUID)) {
        return false;
      }
      if (this.excludedIds.has(accessory.UUID)) {
        return true;
      }
      const cached = accessory.context.device;
      if (cached?.deviceId !== accessory.UUID) {
        return false;
      }
      return this.ignoredName(cached.label) || (Array.isArray(rules) && rules.some(rule =>
        rule && Object.keys(rule).length === 1 && rule.deviceId === accessory.UUID));
    }));
  }

  unregisterDevices(devices, all = false) {
    const visible = new Set(devices.map(device => device.deviceId));
    this.unregister(this.accessories.filter(accessory => all || !visible.has(accessory.UUID)));
  }

  private unregister(removed: PlatformAccessory[]): void {
    if (removed.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, removed);
      for (const accessory of removed) {
        this.accessories.splice(this.accessories.indexOf(accessory), 1);
      }
      this.log.info(`Removed ${removed.length} cached accessories from Homebridge`);
    }
  }

  private refreshTargets(devices): Set<string> {
    const ids = new Set<string>();
    const targets = this.config.RefreshCachedAccessories;
    if (Array.isArray(targets)) {
      for (const target of targets) {
        if (typeof target !== 'string' || !target.trim()) {
          continue;
        }
        const matches = devices.filter(device => device.deviceId === target || device.label?.toLowerCase() === target.toLowerCase());
        if (matches.length === 1) {
          ids.add(matches[0].deviceId);
        } else {
          this.log.warn('Cache refresh skipped a missing or ambiguous selection. Use an exact SmartThings device ID');
        }
      }
    }
    return ids;
  }

  discoverDevices(devices) {
    const refresh = this.refreshTargets(devices);
    devices.forEach((device) => {

      this.log.debug('DEVICE DATA: ' + JSON.stringify(device));

      if (this.findSupportedCapability(device)) {
        const existingAccessory = this.accessories.find(accessory => accessory.UUID === device.deviceId);

        if (existingAccessory) {
          // the accessory already exists
          this.log.info('Restoring existing accessory from cache:', existingAccessory.displayName);

          existingAccessory.context.device = device;
          const handler = this.createAccessoryObject(device, existingAccessory);
          this.accessoryObjects.push(handler);
          if (refresh.has(device.deviceId)) {
            handler.removeUnusedServices();
          }
          this.api.updatePlatformAccessories([existingAccessory]);
        } else {
          // the accessory does not yet exist, so we need to create it
          this.log.info('Registering new accessory: ' + device.label);

          // create a new accessory
          const accessory = new this.api.platformAccessory(device.label, device.deviceId);

          // store a copy of the device object in the `accessory.context`
          // the `context` property can be used to store any data about the accessory you may need
          accessory.context.device = device;

          // create the accessory handler for the newly create accessory
          // this is imported from `platformAccessory.ts`

          this.accessoryObjects.push(this.createAccessoryObject(device, accessory));

          // link the accessory to your platform
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        }
      }
    });
  }

  findSupportedCapability(device): boolean {
    // Look at capabilities on main component
    // const component = device.components.find(c => c.id === 'main');

    // if (component) {
    //   return (component.capabilities.find((ca) => MultiServiceAccessory.capabilitySupported(ca.id)));
    // } else {
    //   return (device.components[0].capabilities.find((ca) => MultiServiceAccessory.capabilitySupported(ca.id)));
    // }

    // Look at capabiliiies on all components

    let found = false;
    device.components.forEach(component => {
      if (!found && component.capabilities.find((ca) => MultiServiceAccessory.capabilitySupported(ca.id))) {
        found = true;
      }
    });
    return found;
  }

  createAccessoryObject(device, accessory): MultiServiceAccessory {
    // const component = device.components.find(c => c.id === 'main');

    // let capabilities;
    // if (component) {
    //   capabilities = component.capabilities;
    // } else {
    //   capabilities = device.components[0].capabilities;
    // }

    const acc = new MultiServiceAccessory(this, accessory);
    device.components.forEach(component => {
      acc.addComponent(component.id, component.capabilities.map((c) => c.id));
    });

    return acc;
  }
}
