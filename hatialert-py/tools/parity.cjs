// Checks that the JavaScript fallback engine answers exactly like the Python
// API. Run: node tools/parity.cjs   (needs python3 on PATH)
const { execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");
// fallback.js is a plain browser script; load it the way the page does.
const createFallbackEngine = new Function(fs.readFileSync(path.join(__dirname, "preview/fallback.js"), "utf8") + "\nreturn createFallbackEngine;")();

const H = 3600000;
// The seed holds 83 incidents (13 recent + 70 older for the pattern charts), so
// the first incident this scenario posts is number 84 (checked below).
const NEW = 84;
const login = (role, phone, pin) => ({ method: "POST", path: "/api/auth/login", body: { phone, pin }, login: role });
// forest officers sign in with a password (hatialert/passwords.py)
const OFFICER_PW = "mango rain over doyang";
const loginPw = (role, phone, password) => ({ method: "POST", path: "/api/auth/login", body: { phone, password }, login: role });
const setPw = (as, old_password, password) => ({ as, method: "POST", path: "/api/me/password", body: { old_password, password } });
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const JPEG = b64([0xff, 0xd8, 0xff, 0xe0, ...Array(60).fill(7)]);
const PNG = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(30).fill(1)]);
const WEBM = b64([0x1a, 0x45, 0xdf, 0xa3, ...Array(61).fill(2)]);
const M4A = b64([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, ...Array(20).fill(3)]);
const HTML = b64([..."<html><script>alert(1)</script>"].map((c) => c.charCodeAt(0)));
const media = [
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "photo", data: "data:image/jpeg;base64," + JPEG }, { kind: "photo", data: PNG }, { kind: "voice", data: WEBM }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "photo", data: HTML }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "voice", data: JPEG }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "photo", data: "abc" }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "photo", data: "" }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "video", data: JPEG }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: "nope" } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "voice", data: WEBM }, { kind: "voice", data: M4A }, { kind: "voice", data: WEBM }] } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", attachments: [{ kind: "photo", data: b64([0xff, 0xd8, 0xff, ...Array(1_500_000).fill(0)]) }] } },
  { as: "g", method: "GET", path: "/api/attachments/1" },
  { as: "g", method: "GET", path: "/api/attachments/99" },
  { as: "n", method: "POST", path: "/api/incidents/1/attachments", body: { kind: "photo", data: JPEG } },
  { as: "v", method: "POST", path: "/api/incidents/1/attachments", body: { kind: "voice", data: M4A }, advance: 60000 },
  { as: "v", method: "POST", path: "/api/incidents/1/attachments", body: { kind: "voice", data: M4A } },
  { as: "g", method: "GET", path: "/api/incidents/1" },
  { as: "o", method: "GET", path: "/api/export.csv?days=2" },
];
const S = [
  { method: "GET", path: "/api/meta" },
  { method: "POST", path: "/api/severity", body: { type: "crop_raid", herd_size: 5 } },
  { method: "POST", path: "/api/severity", body: { type: "crop_raid", herd_size: "x" } },
  login("v", "9000000001", "1111"), login("g", "+91 90000 00002", "2222"), loginPw("o", "09000000003", OFFICER_PW),
  { method: "POST", path: "/api/auth/login", body: { phone: "0091 9000000001", pin: "1111" } },
  { method: "POST", path: "/api/auth/login", body: { phone: "00919000000", pin: "1111" } },
  { method: "POST", path: "/api/auth/login", body: { phone: "9000000001", pin: "9999" } },
  { method: "POST", path: "/api/auth/login", body: { phone: "123", pin: "1" } },
  { as: "v", method: "GET", path: "/api/me" },
  { as: "v", method: "GET", path: "/api/overview" },
  { as: "v", method: "GET", path: "/api/incidents" },
  { as: "v", method: "GET", path: "/api/incidents?status=closed" },
  { as: "g", method: "GET", path: "/api/incidents?status=all&village=Baghty" },
  { as: "v", method: "GET", path: "/api/incidents/2" },
  { as: "g", method: "GET", path: "/api/incidents/2" },
  { as: "v", method: "GET", path: "/api/incidents/999" },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "crop_raid", herd_size: "7", village: "Sanis", offset_km: "2", offset_dir: "SW", heading: "N", crop_acres: "1.333", property_inr: "2500", place: "=SUM(A1)", description: " fields " }, advance: H },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "injury", village: "Ralan", lat: 26.07, lng: 94.28 } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Ralan", herd_size: 900 } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Ralan", property_inr: 99999999 } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Ralan", offset_km: 1 } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Nowhere" } },
  { as: "v", method: "GET", path: "/api/incidents?mine=1&status=all" },
  { as: "v", method: "PATCH", path: `/api/incidents/${NEW}`, body: { status: "verified" } },
  { as: "g", method: "PATCH", path: `/api/incidents/${NEW}`, body: { status: "resolved" }, advance: H },
  { as: "g", method: "PATCH", path: `/api/incidents/${NEW}`, body: { status: "verified", note: "Seen" } },
  { as: "g", method: "PATCH", path: `/api/incidents/${NEW}`, body: { status: "responded" }, advance: 2 * H },
  { as: "g", method: "PATCH", path: `/api/incidents/${NEW}`, body: { status: "resolved" } },
  { as: "o", method: "PATCH", path: `/api/incidents/${NEW}`, body: { status: "resolved", note: "Paid" }, advance: 3 * H },
  { as: "g", method: "PATCH", path: `/api/incidents/${NEW}`, body: {} },
  { as: "g", method: "GET", path: `/api/incidents/${NEW}/villages?km=6` },
  { as: "g", method: "POST", path: "/api/alerts", body: { level: "all_clear", message: "Herd left", villages: ["Wozhuro", "Tening"], incident_id: 1 } },
  { as: "g", method: "POST", path: "/api/alerts", body: { level: "warning", message: "", villages: ["Wozhuro"] } },
  { as: "v", method: "GET", path: "/api/alerts" },
  { as: "v", method: "GET", path: "/api/overview" },
  { as: "v", method: "PATCH", path: "/api/me", body: { village: "Tening", radius_km: "10" } },
  { as: "v", method: "GET", path: "/api/overview" },
  { as: "v", method: "PATCH", path: "/api/me", body: { radius_km: 99 } },
  { as: "g", method: "GET", path: "/api/stats" },
  { as: "o", method: "GET", path: "/api/stats?days=7" },
  { as: "o", method: "GET", path: "/api/stats?days=90", advance: 30 * 60000 },
  { as: "o", method: "GET", path: "/api/export.csv?days=90" },
  // hotspots, seasons and time of day (officers only; sample rows only on request)
  { as: "g", method: "GET", path: "/api/stats/patterns" },
  { as: "v", method: "GET", path: "/api/stats/patterns?sample=1" },
  { as: "o", method: "GET", path: "/api/stats/patterns" },
  { as: "o", method: "GET", path: "/api/stats/patterns?sample=1" },
  { as: "o", method: "GET", path: "/api/stats/patterns?months=0&sample=1&cell_km=1" },
  { as: "o", method: "GET", path: "/api/stats/patterns?months=1&sample=1&cell_km=5" },
  { as: "o", method: "GET", path: "/api/stats/patterns?months=3&sample=0" },
  { as: "o", method: "GET", path: "/api/stats/patterns?cell_km=3" },
  { as: "o", method: "GET", path: "/api/stats/patterns?months=121" },
  { as: "o", method: "GET", path: "/api/stats/patterns?months=x" },
  { method: "POST", path: "/api/auth/register", body: { name: "Akum Jamir", phone: "9876543210", village: "Englan", pin: "2468" }, login: "n" },
  { method: "POST", path: "/api/auth/register", body: { name: "Akum Jamir", phone: "9876543210", village: "Englan", pin: "2468" } },
  { as: "n", method: "GET", path: "/api/overview", advance: 25 * H },
  ...media,
  { as: "o", method: "DELETE", path: "/api/sample" },
  { as: "o", method: "GET", path: "/api/stats?days=90" },
  { as: "o", method: "GET", path: "/api/stats/patterns?sample=1&months=0" },
  { as: "v", method: "GET", path: "/api/incidents?mine=1&status=all" },
  { as: "n", method: "POST", path: "/api/auth/logout" },
  { as: "n", method: "GET", path: "/api/me" },
  // security and offline fixes
  { method: "POST", path: "/api/auth/register", body: { name: "Weak Pin", phone: "9812345678", village: "Sanis", pin: "1234" } },
  { method: "POST", path: "/api/auth/register", body: { name: "Same Digits", phone: "9812345678", village: "Sanis", pin: "7777" } },
  { method: "POST", path: "/api/auth/register", body: { name: "Mesen Lotha", phone: "9812345678", village: "Sanis", pin: "5207" }, login: "m" },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", client_id: "offline-0001-abcd" } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", client_id: "offline-0001-abcd" } },
  { as: "v", method: "POST", path: "/api/incidents", body: { type: "sighting", village: "Sanis", client_id: "bad id!" } },
  { as: "m", method: "GET", path: "/api/incidents?status=open" },
  { as: "m", method: "GET", path: "/api/attachments/1" },
  { as: "v", method: "GET", path: "/api/attachments/1" },
  { as: "m", method: "PATCH", path: "/api/me", body: { sms_alerts: false } },
  { as: "g", method: "POST", path: "/api/alerts", body: { level: "info", message: "Patrol tonight", villages: ["Sanis", "Tening"] } },
  { as: "m", method: "PATCH", path: "/api/me", body: { sms_alerts: true } },
  { as: "g", method: "POST", path: "/api/alerts", body: { level: "info", message: "Patrol again", villages: ["Sanis"] } },
  { as: "m", method: "POST", path: "/api/me/pin", body: { old_pin: "0000", pin: "6031" } },
  { as: "m", method: "POST", path: "/api/me/pin", body: { old_pin: "5207", pin: "1111" } },
  { as: "m", method: "POST", path: "/api/me/pin", body: { old_pin: "5207", pin: "5207" } },
  { as: "m", method: "POST", path: "/api/me/pin", body: { old_pin: "5207", pin: "6031" } },
  login("m2", "9812345678", "6031"),
  { as: "m2", method: "POST", path: "/api/me/logout-all" },
  { as: "m", method: "GET", path: "/api/me" },
  { as: "m2", method: "GET", path: "/api/me" },
  ...Array.from({ length: 5 }, () => ({ method: "POST", path: "/api/auth/login", body: { phone: "9000000002", pin: "0000" } })),
  { method: "POST", path: "/api/auth/login", body: { phone: "9000000002", pin: "2222" } },
  { as: "v", method: "GET", path: "/api/me", advance: 31 * 24 * H },
  { as: "v", method: "GET", path: "/api/me" },
  // officer passwords: PINs don't open officer access; rules on new passwords; other sessions end
  login("m3", "9812345678", "6031"),
  { as: "m3", method: "POST", path: "/api/me/password", body: { old_password: "6031", password: "kettle by the paddy gate" } },
  { method: "POST", path: "/api/auth/login", body: { phone: "9000000003", pin: "3333" } },
  { method: "POST", path: "/api/auth/login", body: { phone: "9000000003", password: "not the right one at all" } },
  { method: "POST", path: "/api/auth/login", body: { phone: "9000000003", password: "" } },
  loginPw("o3", "9000000003", OFFICER_PW),
  loginPw("o5", "9000000003", OFFICER_PW),
  { as: "o3", method: "POST", path: "/api/me/pin", body: { old_pin: "3333", pin: "5829" } },
  ...["too short", "aaaaaaaaaaaaaaaaaaaa", "qwertyuiopasdfghjkl", "123456789012345678", "call 9000000003 anytime",
    "Officer Kikon elephant forest", " ".repeat(20), "x".repeat(129), OFFICER_PW].map((pw) => setPw("o3", OFFICER_PW, pw)),
  { as: "o3", method: "POST", path: "/api/me/password", body: { old_password: OFFICER_PW, password: 12345678901234567 } },
  setPw("o3", "nope", "kettle by the paddy gate"),
  setPw("o3", OFFICER_PW, "ｂｒｉｄｇｅ over 3 dark streams"),
  { as: "o3", method: "GET", path: "/api/me" },
  { as: "o5", method: "GET", path: "/api/me" },
  loginPw("o4", "9000000003", "bridge over 3 dark streams"),
  // reports by SMS need the server's webhook secret; the preview has none, so both answer 404
  { method: "POST", path: "/api/sms/inbound", body: { from: "9811111111", text: "HATI Sanis 2" } },
  { method: "GET", path: "/api/nothing" },
  { method: "PUT", path: "/api/meta" },
];

const py = JSON.parse(execFileSync("python3", [path.join(__dirname, "parity_py.py")], { input: JSON.stringify(S), maxBuffer: 1 << 26 }).toString());
let now = 1_800_000_000_000;
const eng = createFallbackEngine(py.seed, { clock: () => now });
const tokens = {};
const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "token").map(([k, x]) => [k, strip(x)])) : v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
let bad = 0;
const firstPost = S.findIndex((st) => st.method === "POST" && st.path === "/api/incidents");
if (JSON.parse(py.results[firstPost].body).id !== NEW) { console.log(`The seed changed: set NEW to the first posted incident's id (${JSON.parse(py.results[firstPost].body).id})`); bad++; }
S.forEach((step, k) => {
  now += step.advance || 0;
  const [p, q = ""] = step.path.split("?");
  const res = eng.handle(step.method, p, q, step.body ? JSON.stringify(step.body) : "", step.as ? "Bearer " + tokens[step.as] : "");
  if (step.login && res.status === 200) tokens[step.login] = JSON.parse(res.body).token;
  const want = py.results[k];
  const norm = (r) => ({ status: r.status, type: r.type, body: r.type.startsWith("text/csv") ? r.body : sortKeys(strip(JSON.parse(r.body))) });
  const a = norm(want), b = norm(res);
  if (!same(a, b)) {
    bad++;
    console.log(`DIFF step ${k}: ${step.method} ${step.path}`);
    console.log("  python:", JSON.stringify(a).slice(0, 600));
    console.log("  js    :", JSON.stringify(b).slice(0, 600));
  }
});
console.log(bad ? `${bad} of ${S.length} responses differ` : `All ${S.length} responses match`);
process.exit(bad ? 1 : 0);
