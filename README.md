# ioBroker.jackery-solarvault

*[Deutsche Version](README.de.md)*

ioBroker adapter for **Jackery SolarVault 3** energy storage systems. It reads the local MQTT data of the device and lets you control it. It is a port of the official Jackery Home Assistant integration ([Jackery-Official/jackery](https://github.com/Jackery-Official/jackery), MIT) and speaks the same protocol.

> Not an official Jackery product. Untested against other than my own hardware so far: the protocol code is ported 1:1 and covered by unit tests, but please report anything that behaves differently on your device.

## How it works

The SolarVault publishes to an MQTT broker that you run (for example Mosquitto or the ioBroker MQTT adapter in broker mode). The adapter connects to the same broker as a client, polls the device every 5 seconds and writes the values into ioBroker states.

## Setup

1. Have an MQTT broker reachable by both the SolarVault and ioBroker.
2. In the Jackery app (version 2.0.0 or newer): **Device details > Settings > MQTT**. Enter broker IP, port, user and password and enable it. The app generates a **token**.
3. In the adapter settings enter the broker connection and add a row per host with its **serial number** and **token**. Several hosts are supported.
4. Start the instance. If the device never answers within 2 minutes, `info.tokenSuspect` is set and an error is logged (the device stays silent when it rejects a token).

Default topic prefix is `hb`. Used topics: `hb/device/<sn>/status`, `hb/device/<sn>/event` (subscribe), `hb/device/<sn>/action` (publish).

## States

Below `jackery-solarvault.0.<SN>.`:

| Channel | Content |
| --- | --- |
| `info` | `available`, `model`, `softver`, `serial`, `lastUpdate`, `tokenSuspect` |
| `status` | operating status (`states` map), work mode, on-grid / CT / meter link status, AC socket status |
| `battery` | SOC, average SOC, charge/discharge power, temperature (°C), min/max cell temperature and cell voltage (newer firmware, scale unconfirmed), battery count, charge/discharge energy (kWh), state, stack power, totals over all expansion batteries (`expansion_count`, `expansion_charge_energy`, `expansion_discharge_energy`, `expansion_charge_power`, `expansion_discharge_power`). `battery_charge_power` / `battery_discharge_power` are the sum of all batteries (type 106, about every 30 s); `internal_battery_charge_power` / `internal_battery_discharge_power` are the main unit alone (type 2) |
| `solar` | total power and energy, PV1 to PV4 |
| `grid` | grid port in/out power and energy, other load, max feed-in |
| `ac_socket` | AC socket input power and in/out energy |
| `energy` | energy flow statistics (PV to battery, battery to grid, ...), system-level CT import/export energy (newer firmware) |
| `settings` | read-back settings (read-only): default output power, follow meter, off-grid fallback, force charge, max system output, standby thresholds (inverter, grid), max PV charge power, charge power of the schedule that currently applies, storm warning on/off and number of windows |
| `calc` | values calculated with the Jackery app formulas: `calc_grid_net_power`, `calc_home_power`, `calc_ac_socket_power`, `calc_batt_net_power`, charge/discharge power |
| `network` | Ethernet connected, WiFi signal (dBm), WiFi SSID, WiFi / Ethernet IP |
| `control` | writable settings, see below |
| `plug_<sn>` | Smart Plug: power, energy, switch, `commMode`, `mqttControllable`, `available` (up to 10) |
| `ct_<sn>` | Smart CT / meter: total, phase A/B/C forward and reverse power, forward/reverse energy, sub type |
| `exp_<sn>` | Expansion battery (e.g. BP2500): SOC, charge and discharge power (newer firmware), charge and discharge energy, available |
| `schedule` | Schedule of the custom mode (read only): `count`, `text` (one line per entry, e.g. `daily 16:30-16:35 charge 500 W`), `json` |
| `storm` | Storm warning windows (read only): `count`, `text`, `json` |
| `collector_<sn>` | Smart meter reader seen by the SolarVault (e.g. EcoTracker, from the `collectors` list): name, import/export power, IP, connected, available. Shown for information only |

Energy values are converted to kWh, temperature to °C. Sub-devices are created automatically when they show up and removed when they are unbound in the app. Sub-devices that have been silent for more than 60 s get `available = false`; the same applies to the host (`info.available`).

### Controls

| State | Device field | Notes |
| --- | --- | --- |
| `control.acSocketSwitch` | `swEps` | boolean |
| `control.autoStandbyAllowed` | `isAutoStandby` | boolean |
| `control.autoStandbyMode` | `autoStandby` | 0 invalid, 1 standby, 2 on |
| `control.socChargeLimit` | `socChgLimit` | limits (default 50-100 %) follow `minSocChg` / `maxSocChg` from the device |
| `control.socDischargeLimit` | `socDischgLimit` | limits (default 5-49 %) follow `minSocDischg` / `maxSocDischg` |
| `control.maxOutputPower` | `maxOutPw` | 0-2500 W in 10 W steps |
| `control.reboot` | `reboot` | button, reboots the host |
| `plug_<sn>.switch` | type 103 | only when the plug has `commMode = 1` (local); cloud plugs (`commMode = 2`) must be switched in the app |

#### Additional controls (optional)

Enable "Enable additional controls" in the adapter settings to get these writable states. Without it their current values are still shown read-only (`settings.*`, `status.work_mode`, `grid.max_feed_grid_power`).

| State | Device field | Notes |
| --- | --- | --- |
| `control.workMode` | `workModel` | 2 self consumption, 4 custom, 7 tariff, 8 AI |
| `control.defaultOutputPower` | `defaultPw` | 0-200 W in 10 W steps, fallback output of custom mode (no schedule active) |
| `control.maxFeedGrid` | `maxFeedGrid` | export limit to the public grid, 0-2500 W in 10 W steps |
| `control.followMeter` | `isFollowMeterPw` | only effective in custom mode |
| `control.offGridFallback` | `offGridDown` | boolean |
| `control.forceCharge` | `socForceChg` | boolean |

### Expansion batteries and alerts

- `exp_<sn>`: expansion batteries (e.g. BP2500) are detected from the energy statistics (type 23, about every 10 minutes) and provide `charge_energy`, `discharge_energy` and `available`. Newer firmware also answers a poll for the battery packs (type 100, `devType` 1): then `soc`, `charge_power` and `discharge_power` of each battery are filled as well (an idle battery reports 0 W). Without an answer these states stay empty; the combined SOC is `battery.average_soc`.
- `schedule.*` and `storm.*`: the schedule of the custom mode (type 104) and the storm warning windows (type 42/43) are read from the device about every 30 s (firmware 1.6.0 and newer; read only, the adapter never writes them). Writing is deliberately not offered: according to the community project every write rewrites a flash sector of the device without wear levelling.
- A meter reader, plug or CT whose host reports `commState = 0` is shown as unavailable after the usual timeout, even though the host keeps sending its last values.
- `control.maxOutputPower` is limited to the hardware limit the device reports in `maxInvStdPw`, if that value is at least 800 W; otherwise 2500 W applies.
- `alert.*`: the topic `hb/device/<sn>/alert` is subscribed (faults, storm warning, threshold alarms): `alertId`, `recordTs`, `json`, and `trigger`, which is set to `true` on every alert message (reset it yourself in scripts).

Write with `ack = false` (as usual in ioBroker). The state is confirmed with `ack = true` as soon as the device reports the new value.

Differences to the Home Assistant integration: read-only duplicates of controllable values (for example the separate `AC Socket Switch` sensor) are merged into the writable `control.*` states, and enum values are numbers with a `states` mapping instead of strings.

## Installation

From GitHub, on the ioBroker system:

```
iobroker url https://github.com/steinhuegel/ioBroker.jackery-solarvault
```

Then create an instance in Admin (or restart the existing one).

### Troubleshooting

Enable "Log raw MQTT messages" in the adapter settings to write every received message to the log at info level (`RAW status: {...}`). Token, WiFi name, IP/MAC addresses and your serial number are masked automatically, so the lines can be pasted into a forum or GitHub issue. Switch it off again afterwards.

## Development

```
npm install
npm test
```

The tests run without ioBroker (`test/protocol.test.js` for the protocol logic, `test/main.smoke.test.js` with in-memory fakes for `mqtt` and `@iobroker/adapter-core`).


## License

MIT. Protocol logic derived from the official Jackery Home Assistant integration, Copyright (c) 2025 Jackery (see `LICENSE`). Additional findings (expansion batteries, alert topic, extra control fields, grid priority fix) taken from the community project csoscd/ha-solarvault (same MIT license, https://github.com/csoscd/ha-solarvault).
