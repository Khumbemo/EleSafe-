/*
  HatiAlert village warning device: ESP32 + relay driving a siren or beacon.

  Polls https://<your server>/api/device/state every poll_seconds with this
  device's key and switches the relay while the village has an active
  elephant warning (24 hours, or until forest staff send an all-clear).

  Board:   any ESP32 dev board (ESP32-WROOM-32, ESP32-S3, ESP32-C3 ...)
  Core:    arduino-esp32 3.x (Boards Manager: "esp32" by Espressif Systems)
  Libraries: none beyond the core (WiFi, HTTPClient, WiFiClientSecure).
             The JSON answer is tiny and read by hand, so ArduinoJson is not
             needed. (With ArduinoJson v7 you could replace readBool()/readLong()
             by deserializeJson(); the field names are the same.)

  Wiring, safety and set-up: see ../README.md. Never wire mains (230 V) unless
  you are a trained electrician; use a certified relay module and a siren with
  its own power supply.

  Fail-safe behaviour:
  - At power-on the relay is OFF.
  - If the server can't be reached, the last known state is kept for at most
    OFFLINE_HOLD_MIN minutes, then the siren stops (and the LED shows offline).
  - If the key is refused (wrong key, device switched off or deleted in
    Admin > Devices), the siren stops at once.
  - The server ends a warning after 24 hours or when an all-clear is sent;
    without the server the siren stops at most OFFLINE_HOLD_MIN minutes later.

  NOTE: written for arduino-esp32 3.x but not compiled by the HatiAlert
  maintainers (no ESP32 toolchain where it was written). Compile and test it
  on the bench before putting it in a village.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <time.h>

// ---------------------------------------------------------------- settings
// Wi-Fi the device joins (a 2.4 GHz network; the ESP32 has no 5 GHz radio).
static const char *WIFI_SSID = "village-wifi";
static const char *WIFI_PASS = "wifi-password";

// Your HatiAlert server, with https:// and no slash at the end.
static const char *SERVER = "https://hatialert.example.org";

// The device key from HatiAlert (More > Admin > Devices > Add device).
// It is shown only once. Treat it like a PIN: anyone with it can read this
// village's warnings (but nothing else).
static const char *DEVICE_KEY = "hd_paste-the-key-here";

// Pins. Most relay modules for microcontrollers switch ON when their input is
// LOW ("active low"); set RELAY_ACTIVE_LOW to false for modules that switch on HIGH.
static const int RELAY_PIN = 26;
static const bool RELAY_ACTIVE_LOW = true;
static const int LED_PIN = 2;          // the on-board LED on most ESP32 dev boards
static const bool LED_ACTIVE_LOW = false;

// Sounding pattern while a warning is active (all times configurable):
// first FULL_PHASE_MIN minutes: ON_S seconds on, OFF_S seconds off;
// after that, while the warning stays: a CHIRP_MS chirp every CHIRP_EVERY_S seconds.
static const uint32_t ON_S = 10;
static const uint32_t OFF_S = 20;
static const uint32_t FULL_PHASE_MIN = 5;
static const uint32_t CHIRP_MS = 1000;
static const uint32_t CHIRP_EVERY_S = 30;
static const uint32_t BOOT_CHIRP_MS = 300;     // short test chirp at power-on (0 = none)

// Keep sounding on the last known state for at most this long without the server.
static const uint32_t OFFLINE_HOLD_MIN = 10;

static const char *FIRMWARE = "esp32-siren/1.0";

// Certificate authorities the server's HTTPS certificate must chain to.
// These are Let's Encrypt's roots (ISRG Root X1 and X2), which the Caddy set-up
// in hatialert-py/deploy uses. Copied from the ca-certificates package;
// X1 SHA-256 fingerprint 96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6,
// X2 69:72:9B:8E:15:A8:6E:FC:17:7A:57:AF:B7:17:1D:FC:64:AD:D2:8C:2F:CA:8C:F1:50:7E:34:45:3C:CB:14:70.
// If your server uses another certificate authority (a government CA, or
// ZeroSSL, which Caddy may fall back to), add its root certificate here in the
// same PEM form; see ../README.md "HTTPS certificate".
static const char *ROOT_CA =
"-----BEGIN CERTIFICATE-----\n"
"MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw\n"
"TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh\n"
"cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4\n"
"WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu\n"
"ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY\n"
"MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygc\n"
"h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+\n"
"0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6U\n"
"A5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sW\n"
"T8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyH\n"
"B5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UC\n"
"B5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUv\n"
"KBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0ahmbWn\n"
"OlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3SzynTn\n"
"jh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWBfEbwrbw\n"
"qHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13hef4Y53CI\n"
"rU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNV\n"
"HRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umbbjANBgkq\n"
"hkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILlaS/V9lZL\n"
"ubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+EgPbk6ZGQ\n"
"3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsisRcOj/KK\n"
"NFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHCgKQ5\n"
"ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7Ur\n"
"TkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwdC\n"
"jNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1NbdWhscdCb+ZAJzVc\n"
"oyi3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+wjChP4kqKOJ2qxq\n"
"4RgqsahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE44Za4rF2LN9d11TPA\n"
"mRGunUHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0j4r7g1SgEEzwxA57d\n"
"emyPxgcYxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh5Xos1AnX5iItreGCc=\n"
"-----END CERTIFICATE-----\n"
"-----BEGIN CERTIFICATE-----\n"
"MIICGzCCAaGgAwIBAgIQQdKd0XLq7qeAwSxs6S+HUjAKBggqhkjOPQQDAzBPMQsw\n"
"CQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJuZXQgU2VjdXJpdHkgUmVzZWFyY2gg\n"
"R3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBYMjAeFw0yMDA5MDQwMDAwMDBaFw00\n"
"MDA5MTcxNjAwMDBaME8xCzAJBgNVBAYTAlVTMSkwJwYDVQQKEyBJbnRlcm5ldCBT\n"
"ZWN1cml0eSBSZXNlYXJjaCBHcm91cDEVMBMGA1UEAxMMSVNSRyBSb290IFgyMHYw\n"
"EAYHKoZIzj0CAQYFK4EEACIDYgAEzZvVn4CDCuwJSvMWSj5cz3es3mcFDR0HttwW\n"
"+1qLFNvicWDEukWVEYmO6gbf9yoWHKS5xcUy4APgHoIYOIvXRdgKam7mAHf7AlF9\n"
"ItgKbppbd9/w+kHsOdx1ymgHDB/qo0IwQDAOBgNVHQ8BAf8EBAMCAQYwDwYDVR0T\n"
"AQH/BAUwAwEB/zAdBgNVHQ4EFgQUfEKWrt5LSDv6kviejM9ti6lyN5UwCgYIKoZI\n"
"zj0EAwMDaAAwZQIwe3lORlCEwkSHRhtFcP9Ymd70/aTSVaYgLXTWNLxBo1BfASdW\n"
"tL4ndQavEi51mI38AjEAi/V3bNTIZargCyzuFJ0nN6T5U6VR5CmD1/iQMVtCnwr1\n"
"/q4AaOeMSQ+2b1tbFfLn\n"
"-----END CERTIFICATE-----\n";

// ---------------------------------------------------------------- shared state
// Written by the polling task, read by loop(). 32-bit values are atomic on the ESP32.
static volatile bool gAlarm = false;          // server says: warning active
static volatile int32_t gAlertId = 0;         // which warning (a new one restarts the pattern)
static volatile uint32_t gLastGoodMs = 0;     // millis() of the last answer from the server
static volatile bool gEverGood = false;
static volatile bool gKeyRefused = false;     // 401/403: wrong key or switched off
static volatile uint32_t gPollS = 30;         // the server's poll_seconds

static void relay(bool on) {
  digitalWrite(RELAY_PIN, (on != RELAY_ACTIVE_LOW) ? HIGH : LOW);
}

static void led(bool on) {
  digitalWrite(LED_PIN, (on != LED_ACTIVE_LOW) ? HIGH : LOW);
}

// ---------------------------------------------------------------- tiny JSON reading
// The server answers e.g. {"village":"Sanis","alarm":true,"level":"warning",
// "alert_id":12,"message":"...","sent_at":...,"until":...,"poll_seconds":30}
static int valueAt(const String &body, const char *key) {
  String k = String("\"") + key + "\"";
  int i = body.indexOf(k);
  if (i < 0) return -1;
  i += k.length();
  while (i < (int)body.length() && (body[i] == ' ' || body[i] == ':')) i++;
  return i;
}

static bool readBool(const String &body, const char *key, bool fallback) {
  int i = valueAt(body, key);
  if (i < 0) return fallback;
  if (body.startsWith("true", i)) return true;
  if (body.startsWith("false", i)) return false;
  return fallback;
}

static long readLong(const String &body, const char *key, long fallback) {
  int i = valueAt(body, key);
  if (i < 0 || body.startsWith("null", i)) return fallback;
  return body.substring(i, i + 20).toInt();
}

// ---------------------------------------------------------------- network
static void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) delay(500);
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("Wi-Fi: %s\n", WiFi.localIP().toString().c_str());
    // Certificate dates are checked against the clock: get the time first.
    configTime(0, 0, "pool.ntp.org", "time.google.com");
    struct tm t;
    getLocalTime(&t, 10000);
  }
}

// One request. Returns the seconds to wait before the next one.
static uint32_t pollOnce() {
  connectWifi();
  if (WiFi.status() != WL_CONNECTED) return 15;
  WiFiClientSecure client;
  client.setCACert(ROOT_CA);
  HTTPClient http;
  http.setConnectTimeout(10000);
  http.setTimeout(10000);
  String url = String(SERVER) + "/api/device/state";
  if (!http.begin(client, url)) return 15;
  http.addHeader("Authorization", String("Bearer ") + DEVICE_KEY);
  http.addHeader("X-HatiAlert-Firmware", FIRMWARE);
  const char *wanted[] = {"Retry-After"};
  http.collectHeaders(wanted, 1);
  int code = http.GET();
  uint32_t wait = gPollS;
  if (code == 200) {
    String body = http.getString();
    gAlarm = readBool(body, "alarm", false);
    gAlertId = (int32_t)readLong(body, "alert_id", 0);
    long p = readLong(body, "poll_seconds", 30);
    gPollS = (p >= 10 && p <= 600) ? (uint32_t)p : 30;
    gKeyRefused = false;
    gLastGoodMs = millis();
    gEverGood = true;
    wait = gPollS;
    Serial.printf("state: %s (alert %ld)\n", gAlarm ? "ALARM" : "quiet", (long)gAlertId);
  } else if (code == 429) {             // asked too soon: the server says how long to wait
    long r = http.header("Retry-After").toInt();
    gLastGoodMs = millis();             // the server answered, so the last state still holds
    wait = (r > 0 && r < 600) ? (uint32_t)r : 10;
  } else if (code == 401 || code == 403) {
    gKeyRefused = true;                 // wrong key, or switched off in Admin > Devices
    gAlarm = false;
    wait = 60;
    Serial.printf("key refused (%d)\n", code);
  } else {
    Serial.printf("server error %d\n", code);   // negative = network/TLS error
    wait = 15;
  }
  http.end();
  return wait;
}

static void pollTask(void *) {
  for (;;) {
    uint32_t wait = pollOnce();
    vTaskDelay(pdMS_TO_TICKS(wait * 1000UL));
  }
}

// ---------------------------------------------------------------- main loop
static int32_t patternAlert = -1;
static uint32_t patternStart = 0;

void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  relay(false);                           // off before anything else
  pinMode(LED_PIN, OUTPUT);
  led(false);
  Serial.begin(115200);
  Serial.printf("\nHatiAlert %s\n", FIRMWARE);
  if (BOOT_CHIRP_MS) { relay(true); delay(BOOT_CHIRP_MS); relay(false); }
  // Network requests block for up to ~20 s, so they run in their own task and
  // the siren pattern below keeps its timing.
  xTaskCreatePinnedToCore(pollTask, "poll", 8192, nullptr, 1, nullptr, 0);
}

void loop() {
  uint32_t now = millis();
  bool online = gEverGood && (now - gLastGoodMs) < OFFLINE_HOLD_MIN * 60000UL;
  bool sound = gAlarm && online && !gKeyRefused;
  bool on = false;
  if (sound) {
    if (gAlertId != patternAlert) { patternAlert = gAlertId; patternStart = now; }   // a new warning: start again
    uint32_t t = now - patternStart;
    uint32_t full = FULL_PHASE_MIN * 60000UL;
    if (t < full) on = (t % ((ON_S + OFF_S) * 1000UL)) < ON_S * 1000UL;
    else on = ((t - full) % (CHIRP_EVERY_S * 1000UL)) < CHIRP_MS;
  } else {
    patternAlert = -1;
  }
  relay(on);

  // LED: fast blink = warning; short blink every 2 s = all quiet and connected;
  // two blinks every 2 s = no server; solid = key refused.
  uint32_t ph = now % 2000;
  bool l;
  if (gKeyRefused) l = true;
  else if (sound) l = (now % 250) < 125;
  else if (online) l = ph < 60;
  else l = ph < 60 || (ph >= 200 && ph < 260);
  led(l);
  delay(20);
}
