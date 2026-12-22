# Village warning devices (siren, light, speaker)

A cheap device in a village can sound a siren or switch on a flashing beacon
while forest staff have an **elephant warning** out for that village. It goes
quiet when staff send an **all-clear** for the village, or 24 hours after the
warning, the same rule the app uses for the warning on its Home screen.

| File | What it is |
|---|---|
| `esp32-siren/esp32-siren.ino` | Arduino program for an ESP32 board with a relay (reference firmware) |
| `simulate.py` | pretends to be a device: polls the server and prints `ALARM` or `quiet` (Python standard library only) |

## How it works

1. An officer adds the device in the app: **More › Admin › Devices › Add a
   device** (name and village). The app shows the **device key** once
   (`hd_…`); copy it into the device's program straight away. Only a hash of
   the key is stored on the server; a lost key can't be shown again, so make
   a new one ("New key"; the old key stops working at once).
2. The device asks the server every 30 seconds:

   ```
   GET /api/device/state
   Authorization: Bearer hd_...
   X-HatiAlert-Firmware: esp32-siren/1.0      (optional, shown in Admin)
   ```

   and gets a small answer:

   ```json
   {"village":"Sanis","alarm":true,"level":"warning","alert_id":12,"message":"Herd of 8 near Sanis school…","sent_at":1790000000000,"until":1790086400000,"poll_seconds":30}
   ```

   `alarm` is the only field a device needs. `alert_id` changes with each new
   warning (the firmware restarts its pattern), `until` is when the warning
   ends by itself (ms since 1970, UTC) unless an all-clear comes first, and
   `poll_seconds` is how often to ask. `message` is the first 80 characters
   of the warning, for devices with a display.
3. Answers other than 200: **401** unknown key (wrong, replaced or the device
   was deleted), **403** the device is switched off in Admin, **429** asked
   sooner than 10 s after the last time (wait the `Retry-After` seconds).
4. Admin › Devices lists each device with its village, when it was last
   heard from ("Never connected", "Last seen 5 min ago"; highlighted when a
   switched-on device has been silent for over 10 minutes, which usually
   means a power cut or lost Wi-Fi), its address, firmware and whether it is
   sounding now. Adding, renaming, moving, new keys, switching off and
   deleting are written to the admin log.

A device key only reads its own village's warning state. It can't sign in to
the app, and an app sign-in can't be used as a device key.

## Try it without hardware

```sh
cd hatialert-py
python -m hatialert                       # demo server on http://127.0.0.1:8000
# sign in as the demo officer (9000000003, password "mango rain over doyang"), More › Admin › Devices › Add a device, copy the key
python devices/simulate.py --url http://127.0.0.1:8000 --token hd_...
#   quiet Sanis
# send an Elephant warning to that village in the app:
#   ALARM Sanis: alert 4: Herd of 8 near the school ... (for up to 24.0 h unless an all-clear comes)
```

`--polls N` stops after N answers; `HATIALERT_DEVICE_TOKEN` can hold the key
instead of `--token`. The test suite runs it against a live server
(`tests/test_devices_sms.py`, `SimulatorTests`).

## Parts

For one siren point (prices are rough, India 2026):

- ESP32 development board (ESP32-WROOM-32 "DevKit", ESP32-S3 or ESP32-C3), about ₹400.
- A **relay module for microcontrollers** (one channel, 3.3 V-compatible
  input, opto-isolated, with a flyback diode), about ₹100. Or a MOSFET module
  for a 12 V load.
- A **12 V siren or beacon** (110 dB piezo sirens and LED beacons are common)
  with its **own 12 V supply**: a 12 V adapter, or a 12 V battery with a
  solar charge controller where power cuts are common.
- A 5 V USB supply for the ESP32 (or a 12 V → 5 V buck converter from the
  siren's supply), an IP65 box, cable glands.
- Wi-Fi in reach (village Wi-Fi, or a cheap 4G router with a data SIM).

## Wiring (12 V siren, relay module)

```
 ESP32 GPIO26 ───────── IN   relay module
 ESP32 3V3 (or 5V*) ─── VCC
 ESP32 GND ──────────── GND

 12 V supply + ──────── COM  relay contact
                        NO ───────── siren +
 12 V supply − ─────────────────────── siren −
```

\* Use the pin your relay module's documentation says; many "5 V" modules
need 5 V on VCC but accept a 3.3 V signal on IN.

- The siren is powered by its own supply; the relay only switches it. Never
  power a siren from the ESP32's pins.
- Use the relay's **NO** (normally open) contact, so the siren is off when the
  ESP32 is off or restarting.
- Most relay modules switch on when IN is LOW ("active low"), which is the
  default in the program (`RELAY_ACTIVE_LOW = true`). If yours clicks the
  opposite way, set it to `false`.
- Put the siren where it can be heard across the village but not right next
  to houses (110 dB at 1 m damages hearing).

## Safety

- **Do not wire mains (230 V AC) yourself unless you are a trained, licensed
  electrician.** Mains wiring in a damp outdoor box can kill. Prefer a 12 V
  siren with a ready-made 12 V adapter that plugs into a socket.
- If a mains siren must be switched, have an electrician use a **certified**
  relay or contactor module rated for the load (look for ISI/BIS or CE
  marking), in a closed, earthed enclosure, with a fuse.
- Keep the box closed and out of children's reach; seal cable entries against
  rain.
- A test chirp of 0.3 s sounds at every power-on (set `BOOT_CHIRP_MS = 0` to
  turn it off). Tell the village before testing.
- This device adds to, never replaces, warnings by phone, text message and in
  person. A power cut or lost Wi-Fi silences it.

## Setting up the ESP32 program

1. Install the Arduino IDE 2 (or `arduino-cli`), then in Boards Manager
   install **esp32 by Espressif Systems, version 3.x**.
2. Open `esp32-siren/esp32-siren.ino` and fill in the settings at the top:
   `WIFI_SSID`, `WIFI_PASS`, `SERVER` (e.g. `https://hatialert.example.org`,
   no slash at the end) and `DEVICE_KEY` (the `hd_…` key from Admin ›
   Devices). Check `RELAY_PIN`, `RELAY_ACTIVE_LOW` and `LED_PIN` for your board.
3. Choose your board (e.g. "ESP32 Dev Module") and port, and upload. No extra
   libraries are needed.
4. Open the Serial Monitor at 115200 baud: you should see `Wi-Fi: …` and then
   `state: quiet (alert 0)` every 30 s. In Admin › Devices the device now
   shows "Last seen just now".
5. Test: send an Elephant warning to the device's village in the app; within
   30 s the siren sounds. Send an All clear; it stops within 30 s. (On a real
   server, warn the village first, or test with the siren disconnected and
   watch the relay LED.)

From the command line instead of the IDE:

```sh
arduino-cli core install esp32:esp32 --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli compile --fqbn esp32:esp32:esp32 devices/esp32-siren
arduino-cli upload  --fqbn esp32:esp32:esp32 -p /dev/ttyUSB0 devices/esp32-siren
```

**Not yet compiled by the maintainers.** The program was written for
arduino-esp32 3.x and syntax-checked against stand-in headers, but the ESP32
toolchain could not be downloaded where it was written. Compile it and test
it on the bench before installing it in a village.

### The sounding pattern

While a warning is active: 10 s on, 20 s off for the first 5 minutes, then a
1 s chirp every 30 s for as long as the warning lasts. Change `ON_S`, `OFF_S`,
`FULL_PHASE_MIN`, `CHIRP_MS` and `CHIRP_EVERY_S` to suit the siren and the
village. A new warning starts the pattern again.

The on-board LED shows the state: short blink every 2 s = connected and
quiet; fast blinking = warning; two blinks every 2 s = can't reach the server;
steady on = key refused (wrong key, or switched off or deleted in Admin).

### Fail-safe behaviour

- The relay is off at power-on and while the program starts.
- When the server can't be reached, the device keeps its last known state for
  at most `OFFLINE_HOLD_MIN` (10) minutes, then goes quiet, so a siren doesn't
  sound for hours after the network fails.
- A refused key (401/403) stops the siren at once.
- Network requests run in their own task, so a slow connection doesn't
  stretch the on/off pattern.

### HTTPS certificate

The program checks the server's certificate against the roots in `ROOT_CA`:
Let's Encrypt's **ISRG Root X1** and **ISRG Root X2** (copied from the
`ca-certificates` package, valid to 2035 and 2040). The Caddy set-up in
`../deploy` gets Let's Encrypt certificates, so this works as it is. If the
server's certificate comes from another authority (a government CA, or
ZeroSSL, which Caddy can fall back to when Let's Encrypt is unreachable), add
that authority's **root** certificate to `ROOT_CA` in the same PEM form. To
see which root a server uses:

```sh
openssl s_client -connect hatialert.example.org:443 -showcerts </dev/null | grep -E "^ *(s|i):"
```

The device sets its clock from `pool.ntp.org` before the first request,
because certificate dates are checked; allow outgoing NTP (UDP 123) on the
village network.
