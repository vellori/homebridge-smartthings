
<p align="center">

<img src="https://github.com/homebridge/branding/raw/master/logos/homebridge-wordmark-logo-vertical.png" width="150">

</p>

[![verified-by-homebridge](https://badgen.net/badge/homebridge/verified/purple)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

# SmerdThings Homebridge Plugin

This personal fork installs from GitHub as `homebridge-smerdthings` while retaining the original `HomeBridgeSmartThings`
platform name, so existing Homebridge configuration can be reused unchanged.

This is a smartthings plugin for Homebridge.  This requires no access to the legacy smartthings app, and doesn't
require a lot of work to install.  It will discover devices automatically as well as unregister devices that are removed
from your smarttthings network.  This is currently under development.

## Version 2.2.0

In OAuth mode, temperature and humidity sensors confirm their readings on
startup and after a failed read, even when the value is unchanged. This
corrects the zero HomeKit can show after a slow inventory read. The plugin
reuses the shared status request. It sets HomeKit's Status Fault flag for
unavailable sensors and for measurements older than 24 hours. A stale
measurement is a last known value. Some HomeKit clients still display that
number without a warning. Check device health in SmartThings.

### Cleaning up cached accessories

In the plugin settings, save your changes and restart the child bridge.

* **Refresh cached accessories** accepts a unique current SmartThings label
  or a device ID. It removes obsolete services after a device profile changes
  and keeps the accessory and its matching services in place. Missing and
  ambiguous selections are skipped. Remove the entry after the refresh.
* **Devices to Ignore** removes every matching SmartThings label from the
  bridge, including cached entries for devices already deleted in SmartThings.
  Keep the exclusion while a device is still in SmartThings. For duplicate
  names, use **Device Ignore Rules** with just the exact device ID instead.
  Removing a service or accessory can affect HomeKit scenes and automations.
* A missing OAuth device alone never triggers removal. Wildcard, integration
  and location filters only remove devices matched in the live inventory.
  A live device's current label takes precedence over a cached label.

## Version 2.1.4

`VirtualSwitchSensors` optionally lists SmartThings device IDs for simple
virtual switches that represent a binary status. HomeKit displays these as
read-only occupancy sensors. On means detected. SmartThings retains its
underlying virtual switch. Use a dedicated signal with no actuator attached.
This option applies only to a single main component with switch and optional
refresh. Remove an ID and restart the child bridge to restore a switch.
Changing service type can affect HomeKit automations for that accessory.

## Version 2.1.3: OAuth and direct pushed updates

Adds an explicit OAuth mode for the paid SmartThings API Developer plan. Existing PAT configurations remain valid.
The package name, platform identifier, accessory UUIDs and ignore rules are preserved. OAuth discovery retains cached
accessories that are outside the account grant instead of deleting them from Apple Home.

* Renews access automatically and atomically saves both rotating tokens in an owner-only file.
  Proactive renewal keeps a fixed deadline at 75 percent of the remaining token lifetime when loaded or renewed.
  Routine API reads do not postpone it, and a failed renewal is retried after a five-minute pause.
* Receives device events over an outbound HTTPS SSE connection using location filters. Device filtering still applies before
  events reach HomeKit. No public webhook or relay subscription is needed. Location filters avoid a SmartThings server error
  observed with device-ID filters during live validation.
  Stream activation accepts only SmartThings' main API host or its regional SSE host returned by the subscription API.
* Disables frequent polling in OAuth mode. Reads use the event-updated cache, with staggered reconciliation every 30 minutes,
  after reconnects, and once after a command. Commands are never automatically replayed.
* Rejects stale attribute events and duplicate event IDs. A snapshot cannot overwrite a pushed update received while it was
  being fetched. Reconciliation does not replay button presses.
* Bounds reconnects, request queues and stream inactivity. After two minutes without the event connection, HomeKit reads
  fail rather than present cached state as current. Reconnection triggers state reconciliation.
* Maintains a private, persistent rolling 31-day request count. Status reads stop at 81,000 calls and other calls at 90,000,
  leaving room below the advertised 100,000-call plan. Other apps on the account also consume the account quota and must be
  monitored separately in the SmartThings Developer Console. Do not delete the usage file to reset the counter.
* Corrects the lock, garage-door and window-shade polling configuration fields in legacy mode.

### Connect an OAuth account

1. Activate the appropriate plan in the [SmartThings Developer Console](https://developer.smartthings.com/console/).
   Register an API Access App for your own household with `r:devices:*`, `x:devices:*`, `r:locations:*` and `sse` permissions.
   Register an HTTPS redirect on your own private Tailscale host, ending in `/oauth/callback`.
   The current Console rejects new HTTP localhost redirects. Older registrations may still accept
   `http://localhost:8766/oauth/callback`.
2. On a trusted desktop, create a private directory outside this repository and an owner-only JSON file containing the
   app's `clientId` and `clientSecret`. Never paste tokens into chat, put them in command arguments, or commit this file.
3. Forward an unused loopback port on the Tailscale host to the desktop's `127.0.0.1:8766` over SSH, and temporarily proxy
   a free Tailnet-only HTTPS port to that forwarded loopback port using Tailscale Serve. Preserve all existing Serve routes.
   Build the plugin and run `node dist/oauthSetup.js /absolute/path/to/private-credentials.json https://your-node.example.ts.net:9449/oauth/callback`.
   The HTTPS URL must exactly match the registered redirect. The helper opens Samsung
   sign-in and accepts the callback on loopback only. Grant access to every device that should remain available in Apple Home.
   The helper saves the access token, refresh token, installed app ID and expiry in the same private file.
   Remove the temporary Serve port and SSH forwarding immediately after linking. Do not use a public code-relay service.
4. Stop the old child bridge before installing the new package and transferring the credential file to the Homebridge host
   over an encrypted connection. Set the file owner to the Homebridge service user and its permissions to `0600`.
   Each installation must use its own credential file. Do not run the desktop helper or another app against the same rotating
   tokens while Homebridge is running.
5. Add `OAuthCredentialsFile` to the existing `HomeBridgeSmartThings` platform configuration. Use its absolute path on the
   Homebridge host. Preserve `_bridge`, device-ignore fields and cached accessories. Remove the legacy `AccessToken` and
   `WebhookToken` from this platform after keeping a private rollback copy.
6. Restart the child bridge and verify the discovery count, the `SmartThings pushed updates connected` message, a real device
   event, and a state read. Monitor the API usage dashboard. SSE filters support up to 100 selected locations.

The credential file contains secrets in plain JSON protected by filesystem ownership and permissions. Use encrypted storage
where available and protect backups equally. A failed or ambiguous refresh may require signing in again. The plugin does
not fall back to PAT access if OAuth fails. To roll back, stop the child bridge and restore the previous package and private
platform configuration without removing its cached accessories.

Official references: [OAuth](https://developer.smartthings.com/docs/service-integrations/oauth),
[token rotation](https://developer.smartthings.com/docs/service-integrations/token-management),
[SSE](https://developer.smartthings.com/docs/service-integrations/sse-subscriptions),
and [plans](https://developer.smartthings.com/smartthingsapi).

## Fixed in version 2.0.2

* Fixed a feedback loop where the request coordinator treated its own intentional pause errors as new network failures, repeatedly extending a 60-second backoff until Homebridge restarted.
* Requests deferred by a global SmartThings pause no longer increment per-device failure counters or mark otherwise healthy devices offline.
* Deferred health recovery checks are logged only at debug level, preventing one warning per device during a global pause.
* Added regression coverage proving requests attempted during backoff do not extend the original pause and that traffic resumes after its initial deadline.

## Version 2.0.1

This release establishes the maintained `homebridge-smerdthings` fork and focuses on safe device selection, current Homebridge compatibility, and reliable SmartThings communication.

### Device filtering and configuration

* Added wildcard device-ignore rules that can match SmartThings metadata including label, manufacturer, integration type, installed app, VIPER endpoint app, and device ID.
* Added precise support for excluding every device supplied by one linked integration, such as a Hue bridge, without relying on device names.
* Added optional device-metadata logging to help build ignore rules. Because this output contains device identifiers, it is disabled by default and should be turned off after configuring rules.
* Added Homebridge UI editors for ignore rules, metadata logging, request timeout, and maximum concurrent requests.
* Preserved the original `HomeBridgeSmartThings` platform name and existing configuration fields, allowing configurations from the original plugin to be reused.

### Stability and SmartThings API handling

* Added one shared SmartThings API client with bounded request timeouts, concurrency control, and global request pacing.
* Limited status refreshes with a 10-second per-device cache, keeping polling below SmartThings' documented per-device request limit even when a shorter sensor interval is configured.
* Staggered polling across the complete polling interval to prevent synchronized request bursts after startup.
* Added exponential backoff for temporary network and server failures and support for SmartThings `X-RateLimit-Reset` and `Retry-After` headers.
* Added bounded HomeKit characteristic reads so temporary SmartThings delays cannot block Homebridge or produce slow-handler warnings.
* Corrected consecutive-failure tracking, offline recovery, command cooldown bookkeeping, and startup promise rejection handling.
* Commands time out safely but are not automatically replayed, avoiding duplicate lock, door, or switch actions after an ambiguous response.
* HTTP 401 and 403 device responses stop repeated status requests immediately while retaining low-frequency recovery checks.
* Added retry handling for transient startup discovery failures and pagination for accounts whose device list spans multiple API pages.
* Removed the per-device startup health-request burst and deduplicated recovery health checks.

### Packaging and verification

* Renamed the installable package to `homebridge-smerdthings` for independent installation while retaining compatibility with the upstream plugin's configuration identity.
* Raised the supported Node.js baseline to Node 18 and verified the plugin on Homebridge 2 with Node.js 24.
* Added automated tests for device filtering, retry headers, transient-error classification, concurrency limits, and bounded queue waits.
* Audited the repository for suspicious behavior and ensured no private Homebridge configuration, access tokens, device IDs, or household device names are included.

## Fixed in version 1.5.20
* Fixed discovery of devices issue where some fans were set up as lights
## Fixed in version 1.5.19
* Handle multi component devices that don't have a "main" component supported by plugin
## Fixed in version 1.5.17
* Handle shades that don't support shadelevel but do support switchlevel.  FIXED
## Fixed in version 1.5.16
* Handle shades that don't support shadelevel but do support switchlevel
## New in version 1.5.15
* Support for optional capaiblities declaration
* AirConditionerService adds fan oscillation switch and optional mode switch only if supported by device's capabilitites
## New in version 1.5.14
* Support for air conditioners optional modes (i.e., Sleep, Speed, WindFree, WindFreeSleep)
* Stop logging warning if battery is low
* Issue with thermostat service making homebridge crash.  If we can't get a status from the thermostat we will return zero for temp to
avoid crash.
## Fixed in version 1.5.13
* Handle invalid response to "getLevel" call in lightservice.  There is a Zooz driver that 
does not return a valid response causing homebridge to fail.
## New in version 1.5.12
* Updated dependencies
## Fixed / New in version 1.5.11
* Added air conditioner support thanks to lucaponzanelli
* Fixed window shade support (wasn't showing up)
## Fixed in version 1.5.10
Fixed window shade support including webhook support for the window shade service.  Added polling paramter for window shades, 
'PollWindowShadesSeconds'
## Fixed in version 1.5.9
* Removed the check for the apostrophe as it caused more issues than solved.  With this change, if you try to add a device
that has a label like "bill's iphone" it may not get excluded, but it solves other issues.
* Update dependencies
## Fixed in version 1.5.7 - 1.5.8
* Issue in some cases where a device label is a number or some non-string type, there would be a failure when setting up the devices.
This occured after release 1.5.2.
## Fixed in version 1.5.6
* Handle missing device label (name)
## Fixed in version 1.5.5
* If smartthings returns an invalid status value on a sensor device, it will retry 5 times before removing the service.

## Fixed in version 1.5.4
Corrected status handling for mult-component devices.
## Fixed in version 1.5.3
* Fixed double push issue on buttons

## New in version 1.5.2
* Support for multi-component devices
* Support for buttons - requires subscription to the webhook service.  See the announcement [here](https://github.com/iklein99/homebridge-smartthings/discussions/141).
<p>
IMPORTANT: Multi-button devices get loaded into the home app with the button numbers not always in the order that they
are on the device.  Also, some devices, like the Aeotec Fob Remote will show 1 more button than there are on the device.
This is because the device reports a main component with a button along with one component for each button.  You will find
that in this case, one of the buttons in the Home app acts as a master, so it will fire for any of the other buttons. 
</p>
<p>
In order to see which buttons are which, you can observe the animation in the Home app as you press buttons so you know how to set up
actions per button.
</p>

## Fixed in version 1.5.2
* Ignore device names with a single quote will not match with the device name coming in from SmartThings due to character code
conversion.  This has been fixed.
## New in version 1.5.1
SmartThings Webhook support is now supported and open to all.  See the announcement [here](https://github.com/iklein99/homebridge-smartthings/discussions/141).
## New in 1.5.0
Support for SmartThings webhook to support real-time update of device state changes.  Support for webhooks is in closed beta at 
the moment, but will be made available soon.  

## Fixed in 1.4.23
* If a sensor service doesn't return a valid value, it will be removed from the device.
* Fixed some state update management in the Thermostat service.

## Fixed in 1.4.22
* Fixed some bugs with thermostat support.  Note that this one is a tough one to test with one thermostat.  Looking for ongoing 
feedback from everyone.

## Added in 1.4.21
* Added support for thermostats.

## Fixed in 1.4.20
* Will wait to request status update from Smartthings if a request is waiting.  In some instances more than one request
come around the same time resulting in redundant requests sent to smartthings while others are in progress.

## New in 1.4.19
* Added back support for Window Shades that support the "WindowShadeLevel" capability.

## Fixed in 1.4.16 / 1.4.17 / 1.4.18
* Fixed issue with some lights could not handle setting hue and saturation individually

## Fixed in 1.4.15
* Improvements to timing issued resulting in switch status flip flopping after a command is sent.

## Fixed in 1.4.14
* Fixed an issue where a valve wasn't detected unless it has a switch capability
* Fixed issue where switches and other items momentarily switch back to previous state when activated.

## Fixed in 1.4.13
* Support for certain multi-component accessories
* Fixed fan support for fans that don't support SwitchLevel

## New in 1.4.12
* Support for CO detector
* Support for Valves (as irrigation valves)

## New in 1.4.11
* Smoke detector support
* The plugin is now verfied!
* Added funding link in homebridge

## Fixed in 1.4.10
* Error messages when light sensor returns 0.  
* Error caused Homebridge to quit during startup
* Error when locks or doors were offline cuases Homebridge to fail.

## Fixed in 1.4.9
Will ignore (warning will be shown) if a battery is returning null.  Won't convert temp to celcius if it is being reported
to in celcius.
## New in 1.4.8
Support for Leak (water) detectors.
## New in 1.4.7
Rearchitecte plugin to handle multi service devices.  Changing the way services are added based on capabilities reported in 
Smartthings rather than the category, which may not be accurate and is an optional field.  

## Fixed in version 1.4.6
There was a timing issue that could cause a crash upon startup.

## Fixed in version 1.4.5
If a lock or door is controlled from Smartthings, the state in HomeKit would not update properly.

## Fixed in version 1.4.4
Delay in updating state right after a command was sent.

## New in version 1.4.3
Added contect sensor support.  Also will stop polling after 5 failures in a row, but restore after 10 minutes to try and reconnect
to a failed accessory.

## Updated in version 1.4.2
Lights now update dynamically as well.
## Updated in version 1.4.1
Switches are polled now, so updates will flow into home kit.  Also some refactoring of code to make more efficient when polling
devices with several associated characterstics / services.

## New in version 1.4.0
Support for PresenceSensor.  These sensors are mapped to Home Kit Occupancy Sensor.

## Fixed in version 1.3.4
If door lock is offline, it caused Homebridge to exit

## Fixed in version 1.3.3
If motion detector was offline, it resulted in an error that resulted in Homebridge exiting.

## Fixed in version 1.3.2
Motion detector was always returning motion after 1.3.1
## Fixed in version 1.3.1
If motion sensor becomes unresponsive, the plugin would cause Smartthings to restart.  This has been fixed.  

## New inf version 1.3.0
Support for motion sensors

## Fixed in version 1.2.2
Fixed type error

## Fixed in version 1.2.1
If a Smartthings switch is found, and it supports the 'switchLevel' capability, then treat it as a lightbulb.

## New in version 1.2.0
Added control of lights that support color control and/or color temperature.

## Fixed in version 1.1.14
Fixed another lock state issue.

## Fixed in version 1.1.13
Fixed lock state issues.

## New in version 1.1.12
Thanks to neegool, can now ignore devices.  To do this, add "IgnoreDevices" to your config file, which is an array of strings.

## New in version 1.1.11
Added continuous polling for garage doors.

## New in version 1.1.10
When polling lock, update target state.

## New in version 1.1.9
Will poll locks to continuously update.  Added a new optional config value "PollLocksSeconds" to control how frequently
we poll.  Default is 10 seconds.  A value of 0 will result in no polling.

## New in version 1.1.8

Added support for Window Shades that support the Window Shade Level command.

## New in verson 1.1.5

Added support for locks.

## Fixed in version 1.1.3

When getting an unexpected state from a garage door, throw a communications exception.

## New in version 1.1.1

Added the ability to specify locations to ignore.  The locations are the names you set in the Smartthings App.  See "How to configure" below to learn how to specify locations to ignore.

## Fixed in version 1.0.2

Config UI now works.  

## Device types supported

Currently, the following have been implemented, because that is what I have access to in my home.  Supports: Switch, Lightbulb, Fan,
Garage Door Opener, Locks and Window Shades that support the WindowShadeLevel command.

## How to configure

You will need to create a Smartthings personal access token.  You can do that here: https://account.smartthings.com/tokens.  Create a
new token and make sure it has all of the device permissions, and if you want to use the Ignore Locations feature, you must include the List Locations (r:locations) permission.  Save your token and add it to the configuration.
<br>
By configuring the WebhookToken, the plugin will attempt to connect to the SmartThings
Webhook Server that we're running and wait for events.  This will result in 
the plugin ignoring the poll settings as polling will not occur.
<br>
This section should be added to the platforms array in your config.json file, but you can now edit using the config UI:
<pre>
        {
            "Name": "Smartthings Plugin",
            "AccessToken": "INSERT YOUR PERSONAL ACCESS TOKEN HERE",
            "WebhookToken": "INSERT WEBHOOK TOKEN HERE",
            "BaseURL": "https://api.smartthings.com/v1",
            "NetworkTimeoutSeconds": 10,
            "MaxConcurrentRequests": 3,
            "GarageDoorMaxPoll": 40,
            "PollLocksSeconds": 15,
            "PollDoorsSeconds": 15,
            "PollSensorsSeconds": 5,
            "PollSwitchesAndLightsSeconds": 15,
            "platform": "HomeBridgeSmartThings",
            "IgnoreLocations": [
                 "My location 1",
                 "My location 2"
             ],
            "IgnoreDevices": [
                "Device to ignore 1",
                "Device to ignore 2"
            ],
            "IgnoreDeviceRules": [
                {
                    "deviceManufacturerCode": "Signify*"
                }
            ],
            "LogDeviceData": false
       }
</pre>
The "IgnoreLocations" array may be omitted.  This array can be used to specify location names, as confogured in the Smartthings app.  All of the devices in these locations will be ignored and not added to Homebridge.  If you add any IgnoreLocations after you had previously started Homebridge with this plugin, those devices will be removed.  You may remove this section to have them added back in.  IMPORTANT: your API token must have the "r:locations" permission in order to ignore locations.<br>

The optional "IgnoreDeviceRules" array can exclude groups of devices using metadata returned by SmartThings. Rules support `*` (any number of characters) and `?` (one character), and matching is case-insensitive. All fields in one rule must match; separate rules are alternatives. Supported fields are `label`, `name`, `manufacturerName`, `deviceManufacturerCode`, `type`, `installedAppId`, `endpointAppId`, and `deviceId`.

For example, a Hue integration may report its manufacturer code as Signify, so `{ "deviceManufacturerCode": "Signify*" }` ignores those devices even when their labels do not contain "Hue". Check the plugin's `DEVICE DATA` log to confirm the value returned for your devices. To target one linked integration more precisely, use its shared `app.installedAppId` or `viper.endpointAppId` value as `{ "installedAppId": "..." }` or `{ "endpointAppId": "..." }`. To ignore every device supplied by a linked cloud SmartApp, use `{ "type": "ENDPOINT_APP" }`; this is intentionally broad and may exclude non-Hue integrations as well.

Existing exact-name entries in "IgnoreDevices" continue to work as before. Devices excluded by either option are also removed from Homebridge's accessory cache on the next restart.

`NetworkTimeoutSeconds` and `MaxConcurrentRequests` are optional stability controls and can also be edited in the Homebridge UI. Their defaults are 10 seconds and three concurrent requests. The plugin additionally paces SmartThings traffic, keeps status requests below SmartThings' documented per-device limit with a 10-second cache, honors `X-RateLimit-Reset` and `Retry-After` after rate limiting, and applies exponential backoff to temporary network and server failures. Commands are not automatically retried because repeating a lock, door, or switch command after an ambiguous response may be unsafe.

To find the metadata for your devices, temporarily set `"LogDeviceData": true` and restart Homebridge. Each device will be written to the normal Homebridge log with the prefix `SMARTTHINGS DEVICE DATA`. Device data is logged before ignore rules are applied, so excluded devices are included too. Look for the Hue device's `manufacturerName`, `type`, and `app.installedAppId`, configure the narrowest rule shared by the devices you want to exclude, and then set `LogDeviceData` back to `false` because the output includes device identifiers and can be verbose.

You need to restart Homebridge when you make changes to this file.
