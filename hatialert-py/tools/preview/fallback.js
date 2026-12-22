/* JavaScript stand-in for hatialert/api.py, used by the hosted preview only
   when the browser refuses to run Python (WebAssembly blocked). It mirrors
   the Python API route for route; tools/parity.cjs checks the two agree.
   Seed rows come from the Python seed, exported by build_preview.py. */
function createFallbackEngine(SEED, opts = {}) {
  const clock = opts.clock || (() => Date.now());
  const M = SEED.meta;
  const DAY = 86400000, HOUR = 3600000;
  const OPEN = ["reported", "verified", "responded"];
  const STAFF = ["guard", "officer"];
  const VBY = Object.fromEntries(M.villages.map((v) => [v.name, v]));
  const TYPES = Object.fromEntries(M.types.map((t) => [t.key, t]));
  const SEVL = Object.fromEntries(M.severities.map((s) => [s.key, s.label]));
  const STL = Object.fromEntries(M.statuses.map((s) => [s.key, s.label]));
  const ALL = Object.fromEntries(M.alert_levels.map((a) => [a.key, a.label]));
  const DIRS = M.directions, LIM = M.limits;
  // limits mirrored from api.py
  const SESSION_IDLE = 30 * DAY, SESSION_MAX = 180 * DAY, WINDOW = 15 * 60000;
  const MAX_PAIR = 5, MAX_IP = 30, MAX_PHONE_DAY = 20, IP = "local";
  const REPORTS_PER_HOUR = { villager: 20, guard: 100, officer: 100 }, ALERTS_PER_HOUR = 30, UPLOAD_PER_DAY = 60000000;
  const R = 6371.0088, rad = (d) => (d * Math.PI) / 180, deg = (r) => (r * 180) / Math.PI;

  // -- data, re-based so sample times are relative to now ---------------
  const base = clock();
  const db = {
    users: SEED.users.map((u) => ({ ...u, created_at: base + u.created_at })),
    sessions: [],
    incidents: SEED.incidents.map((i) => ({ ...i, created_at: base + i.created_at, updated_at: base + i.updated_at })),
    events: SEED.events.map((e) => ({ ...e, at: base + e.at })),
    alerts: SEED.alerts.map((a) => ({ ...a, sent_at: base + a.sent_at })),
    attachments: [],
  };
  const nextId = (t) => db[t].reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const attempts = []; // {phone, ip, at}

  class E { constructor(status, message, field = null) { this.status = status; this.message = message; this.field = field; } }

  // -- domain -----------------------------------------------------------
  function classify(kind, herd, cas) {
    if (cas > 0 || kind === "death" || kind === "injury") return "critical";
    if (kind === "property_damage") return "high";
    if (kind === "crop_raid") return herd >= 5 ? "high" : "medium";
    if (kind === "herd_movement" && herd >= 10) return "high";
    if (kind === "sighting" && herd >= 5) return "medium";
    return "low";
  }
  function hav(a1, o1, a2, o2) {
    const p1 = rad(a1), p2 = rad(a2), dp = p2 - p1, dl = rad(o2 - o1);
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function bearing(a1, o1, a2, o2) {
    const p1 = rad(a1), p2 = rad(a2), dl = rad(o2 - o1);
    const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  const compass = (b) => DIRS[Math.floor((b % 360) / 45 + 0.5) % 8];
  const round = (x, n) => Number(x.toFixed(n));
  function destination(lat, lng, km, dir) {
    if (km <= 0 || !DIRS.includes(dir)) return [lat, lng];
    const th = rad(DIRS.indexOf(dir) * 45), d = km / R, p1 = rad(lat), l1 = rad(lng);
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(th));
    const l2 = l1 + Math.atan2(Math.sin(th) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [round(deg(p2), 5), round(deg(l2), 5)];
  }
  // geo.utm (WGS 84 -> UTM zone 46N, metres), term for term as in geo.py
  const utm = (() => {
    const f = 1 / 298.257223563, n = f / (2 - f), A = 6378137.0 / (1 + n) * (1 + n ** 2 / 4 + n ** 4 / 64);
    const AL = [n / 2 - 2 * n ** 2 / 3 + 5 * n ** 3 / 16, 13 * n ** 2 / 48 - 3 * n ** 3 / 5, 61 * n ** 3 / 240];
    const C = 2 * Math.sqrt(n) / (1 + n), rd = (d) => d * (Math.PI / 180); // math.radians
    return (lat, lon) => {
      const phi = rd(lat), dl = rd(lon - 93.0);
      const t = Math.sinh(Math.atanh(Math.sin(phi)) - C * Math.atanh(C * Math.sin(phi)));
      const xi = Math.atan2(t, Math.cos(dl)), eta = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
      let se = 0, sn = 0;
      AL.forEach((a, j) => { se += a * Math.cos(2 * (j + 1) * xi) * Math.sinh(2 * (j + 1) * eta); sn += a * Math.sin(2 * (j + 1) * xi) * Math.cosh(2 * (j + 1) * eta); });
      return [500000.0 + 0.9996 * A * (eta + se), 0.0 + 0.9996 * A * (xi + sn)];
    };
  })();
  const floorDiv = (x, w) => Math.floor((x - (x % w)) / w); // Python float //
  // domain.SEVERITY_WEIGHT, NIGHT_*, GRID_CELL_KM, ist_month_hour, ist_month_start
  const WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 }, NIGHT_FROM = 18, NIGHT_TO = 6, CELLS_KM = [1, 2, 5];
  const istParts = (ms) => { const d = new Date(Math.floor(ms / 1000) * 1000 + 5.5 * HOUR); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCHours()]; };
  const isNight = (hr) => hr >= NIGHT_FROM || hr < NIGHT_TO;
  const istMonthStart = (ms, back) => { const [y, m] = istParts(ms), k = y * 12 + m - 1 - back; return Date.UTC(Math.floor(k / 12), ((k % 12) + 12) % 12, 1) - 5.5 * HOUR; };
  const ist = (ms) => new Date(ms + 5.5 * HOUR).toISOString();
  const istDate = (ms) => ist(ms).slice(0, 10);
  const istStamp = (ms) => ist(ms).slice(0, 16).replace("T", " ");
  const ref = (id, ms) => "HA-" + ist(ms).slice(2, 4) + ist(ms).slice(5, 7) + "-" + String(id).padStart(4, "0");

  // -- input helpers (same messages as api.py) ---------------------------
  const fmt = (n) => String(n);
  function num(body, key, kind, lo, hi, dflt = 0) {
    let raw = body[key] === undefined ? dflt : body[key];
    if (raw === "" || raw === null) raw = dflt;
    let val;
    if (kind === "int") {
      if (typeof raw === "boolean") val = +raw;
      else if (typeof raw === "number") val = Math.trunc(raw);
      else if (/^\s*[+-]?\d+\s*$/.test(String(raw))) val = parseInt(raw, 10);
      else throw new E(400, "Enter a number.", key);
    } else {
      val = typeof raw === "number" ? raw : /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(String(raw)) ? parseFloat(raw) : NaN;
      if (typeof raw !== "number" && Number.isNaN(val)) throw new E(400, "Enter a number.", key);
    }
    if (Number.isNaN(val) || val < lo || val > hi) throw new E(400, `Enter a value from ${fmt(lo)} to ${fmt(hi)}.`, key);
    return val;
  }
  function text(body, key, max, required = false) {
    const val = String(body[key] || "").trim();
    if (required && !val) throw new E(400, "This field is required.", key);
    if (val.length > max) throw new E(400, `Keep this under ${max} characters.`, key);
    return val;
  }
  function village(body, key = "village") {
    if (!(body[key] in VBY)) throw new E(400, "Choose a village from the list.", key);
    return body[key];
  }
  function phone(raw) {
    let d = String(raw || "").replace(/\D/g, "");
    if (d.length === 14 && d.startsWith("0091")) d = d.slice(2); // same as api.normalize_phone
    if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
    if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
    if (!/^[6-9]\d{9}$/.test(d)) throw new E(400, "Enter a 10-digit mobile number.", "phone");
    return d;
  }
  // media: same rules as domain.MEDIA / api._media
  const MEDIA = M.media;
  function sniff(b) {
    const s4 = String.fromCharCode(...b.slice(0, 4)), s8_12 = String.fromCharCode(...b.slice(8, 12));
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, k) => b[k] === x)) return "image/png";
    if (s4 === "RIFF" && s8_12 === "WEBP") return "image/webp";
    if (s4 === "RIFF" && s8_12 === "WAVE") return "audio/wav";
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm";
    if (s4 === "OggS") return "audio/ogg";
    if (String.fromCharCode(...b.slice(4, 8)) === "ftyp") return "audio/mp4";
    if (String.fromCharCode(...b.slice(0, 3)) === "ID3" || (b.length > 1 && b[0] === 0xff && [0xfb, 0xf3, 0xf2, 0xfa].includes(b[1]))) return "audio/mpeg";
    return null;
  }
  function media(item, field = "attachments") {
    if (!item || typeof item !== "object" || Array.isArray(item) || !(item.kind in MEDIA) || item.kind === "voice_max_seconds") throw new E(400, "Attach a photo or a voice note.", field);
    const kind = item.kind, rule = MEDIA[kind];
    let raw = String(item.data || "");
    if (raw.startsWith("data:")) raw = raw.slice(raw.indexOf(",") + 1 || raw.length);
    raw = raw.replace(/\s/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4) throw new E(400, "That file didn't upload properly. Try again.", field);
    const pad = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0, size = (raw.length / 4) * 3 - pad;
    if (!size) throw new E(400, "That file is empty.", field);
    if (size > rule.max_bytes) throw new E(413, `Each ${kind === "photo" ? "photo" : "voice note"} must be under ${rule.max_bytes / 1e6} MB.`, field);
    const head = Uint8Array.from(atob(raw.slice(0, 24)), (c) => c.charCodeAt(0));
    const mime = sniff(head);
    if (!rule.mimes.includes(mime)) throw new E(415, kind === "photo" ? "Use a JPEG, PNG or WebP photo." : "Use a recording in MP3, M4A, WebM, Ogg or WAV.", field);
    return { kind, mime, size, data: raw };
  }
  function mediaList(items, existing = {}) {
    if (items === undefined || items === null) return [];
    if (!Array.isArray(items)) throw new E(400, "Attach a photo or a voice note.", "attachments");
    const out = items.map((i) => media(i)), counts = { ...existing };
    for (const m of out) {
      counts[m.kind] = (counts[m.kind] || 0) + 1;
      if (counts[m.kind] > MEDIA[m.kind].max_count) throw new E(400, `A report can have up to ${MEDIA[m.kind].max_count} ${m.kind === "photo" ? "photos" : "voice notes"}.`, "attachments");
    }
    return out;
  }
  function quota(u, adding, now) {
    if (adding && db.attachments.filter((a) => a.user_id === u.id && a.created_at >= now - DAY).reduce((s, a) => s + a.size, 0) + adding > UPLOAD_PER_DAY)
      throw new E(413, "You've uploaded a lot of photos and recordings today. Try again tomorrow.", "attachments");
  }
  const attsOf = (iid) => db.attachments.filter((a) => a.incident_id === iid).sort((a, b) => a.id - b.id);
  function addAttachment(iid, m, uid, at) { db.attachments.push({ id: nextId("attachments"), incident_id: iid, kind: m.kind, mime: m.mime, size: m.size, data: m.data, user_id: uid, created_at: at }); }
  const cell = (v) => (typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? "'" + v : v);
  const csvField = (v) => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const pyNum = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v)); // Python prints floats as 1.0

  // -- views ------------------------------------------------------------
  // forest officers sign in with a password (hatialert/passwords.py); everyone else with a PIN
  const needsPassword = (u) => u.role === "officer";
  const mustChange = (u) => !!u.must_change_pin || ((u.secret_kind || "pin") === "password") !== needsPassword(u);
  const userView = (u) => ({ id: u.id, name: u.name, phone: u.phone, village: u.village, role: u.role, radius_km: u.radius_km,
    phone_verified: !!u.phone_verified, must_change_pin: mustChange(u), sms_alerts: !!u.sms_alerts, secret: needsPassword(u) ? "password" : "pin" });
  // passwords.py: NFKC, 15-128 characters (code points), predictable values refused
  const PW_MIN = 15, PW_MAX = 128;
  const nfkc = (v) => String(v ?? "").normalize("NFKC");
  const cps = (s) => [...s];
  const fold = (s) => s.toLowerCase().replace(/ß/g, "ss"); // ~ str.casefold()
  const CONTEXT = ["hatialert", "hati", "alert", "elephants", "elephant", "wokha", "nagaland", "nagamese", "forest", "officer", "password", "passw0rd", "admin", "welcome", "qwerty", "letmein"];
  const RUNS0 = ["abcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnm", "qazwsxedcrfvtgbyhnujmikolp", "1234567890".repeat(3), "0987654321".repeat(3), "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p"];
  const RUNS = [...RUNS0, ...RUNS0.map((r) => [...r].reverse().join(""))];
  function pwProblem(password, name, ph) {
    const pw = nfkc(password), n = cps(pw).length;
    const short = `Use at least ${PW_MIN} characters. Four or more unrelated words work well.`;
    if (n < PW_MIN) return short;
    if (n > PW_MAX) return `Keep it under ${PW_MAX + 1} characters.`;
    if (!pw.trim()) return short;
    const low = fold(pw), squashed = low.replace(/\s+/gu, "");
    if (new Set(cps(squashed)).size < 5) return "That password is too easy to guess. Avoid repeating the same few characters.";
    if (RUNS.some((r) => r.includes(squashed))) return "That password is too easy to guess. Avoid keyboard and number runs.";
    const digits = String(ph || "").replace(/\P{Nd}/gu, "");
    if (digits.length >= 10 && low.replace(/\P{Nd}/gu, "").includes(digits.slice(-10))) return "Don't put your phone number in your password.";
    const words = [...CONTEXT, ...(fold(name || "").match(/[\p{L}\p{Nl}\p{No}]{3,}/gu) || [])];
    let rest = low;
    if (digits.length >= 10) rest = rest.split(digits.slice(-10)).join(" ");
    for (const w of [...new Set(words)].sort((a, b) => b.length - a.length)) rest = rest.split(w).join(" ");
    if (rest.replace(/[^\p{L}\p{N}]/gu, "").length < 8) return "Don't build it from the app's name, your name or words like 'forest' and 'elephant'.";
    return null;
  }
  const clearAttempts = (p) => { for (let k = attempts.length - 1; k >= 0; k--) if (attempts[k].phone === p) attempts.splice(k, 1); };
  function checkCurrent(u, value, field, message) {
    if (cps(nfkc(value)).slice(0, PW_MAX * 4).join("") !== u.pin) { const now = clock(); loginBlock(u.phone, now); attempts.push({ phone: u.phone, ip: IP, at: now }); throw new E(400, message, field); }
  }
  function weakPin(body, key = "pin") {
    const pin = String(body[key] ?? "");
    if (!/^\d{4,6}$/.test(pin)) throw new E(400, "Choose a PIN of 4 to 6 digits.", key);
    if (new Set(pin).size === 1 || "0123456789".includes(pin) || "9876543210".includes(pin)) throw new E(400, "That PIN is too easy to guess. Avoid repeated or running digits.", key);
    return pin;
  }
  function loginBlock(phone, now) {
    const f = (since, ph, ip) => attempts.filter((a) => a.at >= since && (ph == null || a.phone === ph) && (ip == null || a.ip === ip)).map((a) => a.at);
    const pair = f(now - WINDOW, phone, IP), net = f(now - WINDOW, null, IP), day = f(now - DAY, phone, null);
    if (day.length >= MAX_PHONE_DAY) throw new E(429, "Too many wrong PINs for this number today. Ask a forest officer to unlock it.", "pin");
    for (const [hits, cap] of [[pair, MAX_PAIR], [net, MAX_IP]]) {
      if (hits.length >= cap) throw new E(429, `Too many wrong PINs. Try again in ${Math.ceil((WINDOW - (now - hits[hits.length - cap])) / 60000)} min.`, "pin");
    }
  }
  const userById = (id) => db.users.find((u) => u.id === id) || null;
  const byCreated = (a, b) => b.created_at - a.created_at || b.id - a.id;
  function incView(r, viewer, events) {
    const staff = viewer && STAFF.includes(viewer.role), mine = !!(viewer && r.reporter_id === viewer.id);
    const out = {};
    for (const k of ["id", "type", "severity", "status", "herd_size", "casualties", "crop_acres", "property_inr", "heading", "village", "lat", "lng", "place", "description", "created_at", "updated_at"]) out[k] = r[k];
    Object.assign(out, { ref: ref(r.id, r.created_at), type_label: TYPES[r.type].label, severity_label: SEVL[r.severity], status_label: STL[r.status], open: OPEN.includes(r.status), sample: !!r.sample, mine, source: r.source || "app" });
    if (staff && r.source === "sms") out.sms_from = r.sms_from; // SMS reports come only through the Python server
    out.attachments = attsOf(r.id).map((a) => ({ id: a.id, kind: a.kind, mime: a.mime, size: a.size, created_at: a.created_at }));
    out.attachments = staff || mine ? out.attachments : [];
    out.attachments_hidden = staff || mine ? 0 : attsOf(r.id).length;
    if (staff || mine) { const u = userById(r.reporter_id); out.reporter = u ? { name: u.name, phone: u.phone, phone_verified: !!u.phone_verified } : null; }
    if (events) {
      out.events = events.map((e) => { const u = userById(e.user_id); return { status: e.status, status_label: STL[e.status], note: e.note, at: e.at, by: u && (staff || STAFF.includes(u.role)) ? u.name : null, by_role: u ? u.role : null }; });
      out.can_attach = !!(staff || mine);
      out.next = M.transitions[r.status].filter((s) => viewer && M.transition_roles[s].includes(viewer.role));
    }
    return out;
  }
  const eventsOf = (id) => db.events.filter((e) => e.incident_id === id).sort((a, b) => a.at - b.at || a.id - b.id);
  const alertsSorted = () => [...db.alerts].sort((a, b) => b.sent_at - a.sent_at || b.id - a.id);
  function activeWarnings(now) {
    const latest = {};
    for (const a of alertsSorted().slice(0, 200).reverse()) if (a.level === "warning" || a.level === "all_clear") for (const v of a.villages) latest[v] = a;
    const out = {};
    for (const [v, a] of Object.entries(latest)) if (a.level === "warning" && now - a.sent_at < DAY) out[v] = a;
    return out;
  }
  const alertView = (a, user, active) => ({ id: a.id, level: a.level, level_label: ALL[a.level], message: a.message, villages: a.villages, incident_id: a.incident_id, by: userById(a.user_id)?.name ?? null, sent_at: a.sent_at, sample: !!a.sample, affects_me: a.villages.includes(user.village), active: active.has(a.id) });
  const activeIds = () => new Set(Object.values(activeWarnings(clock())).map((a) => a.id));
  function getIncident(id) { const r = db.incidents.find((i) => i.id === +id); if (!r) throw new E(404, "No incident with that number."); return r; }
  function addEvent(iid, status, note, uid, at, newStatus) {
    db.events.push({ id: nextId("events"), incident_id: iid, status, note, user_id: uid, at });
    const r = getIncident(iid); r.updated_at = at; if (newStatus) r.status = newStatus;
  }
  function session(u) { const token = "fb-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); const at = clock(); db.sessions.push({ token, user_id: u.id, created: at, seen: at }); return { token, user: userView(u) }; }
  function windowRows(q) {
    const days = num(q, "days", "int", 1, 365, 30), since = clock() - days * DAY;
    return [days, db.incidents.filter((i) => i.created_at >= since).sort(byCreated)];
  }
  function firstTimes(status) { const out = {}; for (const e of db.events) if (e.status === status && (out[e.incident_id] === undefined || e.at < out[e.incident_id])) out[e.incident_id] = e.at; return out; }
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };

  // -- routes -----------------------------------------------------------
  const routes = [
    ["GET", /^\/api\/meta$/, null, () => ({ ...M, demo_accounts: SEED.demo_accounts })],
    ["POST", /^\/api\/severity$/, null, (u, b) => {
      if (!(b.type in TYPES)) throw new E(400, "Choose what happened.", "type");
      const s = classify(b.type, num(b, "herd_size", "int", ...LIM.herd_size, 1), num(b, "casualties", "int", ...LIM.casualties));
      return { severity: s, label: SEVL[s] };
    }],
    ["POST", /^\/api\/auth\/login$/, null, (u, b) => {
      const p = phone(b.phone), now = clock();
      loginBlock(p, now);
      const found = db.users.find((x) => x.phone === p);
      const byPassword = "password" in b, secret = cps(nfkc(byPassword ? b.password : b.pin)).slice(0, PW_MAX * 4).join("");
      if (!found || !secret || secret !== found.pin) {
        attempts.push({ phone: p, ip: IP, at: now });
        if (byPassword) throw new E(401, "That phone number and password don't match.", "password");
        throw new E(401, "That phone number and PIN don't match.", "pin");
      }
      if (!found.active) throw new E(403, "This account is switched off. Contact the forest office.", "phone");
      clearAttempts(p);
      db.sessions = db.sessions.filter((x) => now - x.seen <= SESSION_IDLE && now - x.created <= SESSION_MAX);
      return session(found);
    }],
    ["POST", /^\/api\/auth\/register$/, null, (u, b) => {
      const name = text(b, "name", LIM.name, true);
      if (name.length < 2) throw new E(400, "Enter your full name.", "name");
      const p = phone(b.phone), v = village(b), pin = weakPin(b);
      if (db.users.some((x) => x.phone === p)) throw new E(409, "This number is already registered. Sign in instead.", "phone");
      const nu = { id: nextId("users"), name, phone: p, village: v, role: "villager", radius_km: 5, pin, sample: 0, created_at: clock(),
        phone_verified: 0, must_change_pin: 0, active: 1, sms_alerts: 1, secret_kind: "pin" };
      db.users.push(nu);
      return session(nu);
    }],
    ["POST", /^\/api\/auth\/logout$/, "user", (u) => { db.sessions = db.sessions.filter((s) => s.token !== u._token); return { ok: true }; }],
    ["POST", /^\/api\/me\/logout-all$/, "user", (u) => { db.sessions = db.sessions.filter((s) => s.user_id !== u.id || s.token === u._token); return { ok: true }; }],
    ["POST", /^\/api\/me\/pin$/, "user", (u, b) => {
      if (needsPassword(u)) throw new E(400, "Forest officers sign in with a password. Use Change password instead.", "pin");
      checkCurrent(u, b.old_pin, "old_pin", "Your current PIN isn't right.");
      const pin = weakPin(b, "pin");
      if (pin === u.pin) throw new E(400, "Choose a PIN different from the old one.", "pin");
      Object.assign(userById(u.id), { pin, must_change_pin: 0, secret_kind: "pin" });
      db.sessions = db.sessions.filter((s) => s.user_id !== u.id || s.token === u._token);
      return userView(userById(u.id));
    }],
    ["POST", /^\/api\/me\/password$/, "user", (u, b) => {
      if (!needsPassword(u)) throw new E(400, "Only forest officers use a password. Change your PIN instead.", "password");
      checkCurrent(u, b.old_password, "old_password", (u.secret_kind === "password" && !u.must_change_pin) ? "Your current password isn't right." : "Your current PIN or temporary password isn't right.");
      if (typeof b.password !== "string") throw new E(400, pwProblem(""), "password");
      const why = pwProblem(b.password, u.name, u.phone);
      if (why) throw new E(400, why, "password");
      const pw = nfkc(b.password);
      if (pw === u.pin) throw new E(400, "Choose a password different from the old one.", "password");
      Object.assign(userById(u.id), { pin: pw, must_change_pin: 0, secret_kind: "password" });
      db.sessions = db.sessions.filter((s) => s.user_id !== u.id || s.token === u._token);
      clearAttempts(u.phone);
      return userView(userById(u.id));
    }],
    ["GET", /^\/api\/me$/, "user", (u) => userView(u)],
    ["PATCH", /^\/api\/me$/, "user", (u, b) => {
      const f = {};
      if ("name" in b) f.name = text(b, "name", LIM.name, true);
      if ("village" in b) f.village = village(b);
      if ("radius_km" in b) f.radius_km = num(b, "radius_km", "float", ...LIM.radius_km);
      if ("sms_alerts" in b) f.sms_alerts = b.sms_alerts ? 1 : 0;
      Object.assign(userById(u.id), f);
      return userView(userById(u.id));
    }],
    ["GET", /^\/api\/incidents$/, "user", (u, b, q) => {
      const status = q.status || "open";
      let rows = db.incidents;
      if (q.mine === "1") rows = rows.filter((r) => r.reporter_id === u.id);
      else if (status !== "open" && !STAFF.includes(u.role)) throw new E(403, "Only forest staff can see closed cases.");
      if (status === "open") rows = rows.filter((r) => OPEN.includes(r.status));
      else if (status === "closed") rows = rows.filter((r) => !OPEN.includes(r.status));
      else if (status !== "all") throw new E(400, "status must be open, closed or all.");
      if (q.village) rows = rows.filter((r) => r.village === q.village);
      return [...rows].sort(byCreated).slice(0, 500).map((r) => incView(r, u));
    }],
    ["GET", /^\/api\/incidents\/(\d+)$/, "user", (u, b, q, id) => { const r = getIncident(id); return incView(r, u, eventsOf(r.id)); }],
    ["POST", /^\/api\/incidents$/, "user", (u, b) => {
      const cid = b.client_id === undefined ? null : b.client_id;
      if (cid !== null) {
        if (typeof cid !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(cid)) throw new E(400, "Bad report id.", "client_id");
        const dup = db.incidents.find((i) => i.reporter_id === u.id && i.client_id === cid);
        if (dup) return incView(dup, u, eventsOf(dup.id));
      }
      const now0 = clock();
      if (db.incidents.filter((i) => i.reporter_id === u.id && !i.sample && i.created_at >= now0 - HOUR).length >= REPORTS_PER_HOUR[u.role])
        throw new E(429, "You've sent a lot of reports in the last hour. Wait a little, or phone the forest office if it's urgent.");
      if (!(b.type in TYPES)) throw new E(400, "Choose what happened.", "type");
      const v = village(b);
      const herd = num(b, "herd_size", "int", ...LIM.herd_size, 1);
      let cas = num(b, "casualties", "int", ...LIM.casualties);
      if ((b.type === "injury" || b.type === "death") && cas === 0) cas = 1;
      const heading = b.heading || "";
      if (heading && !DIRS.includes(heading)) throw new E(400, "Choose a direction from the list.", "heading");
      let lat, lng;
      if ("lat" in b && "lng" in b && b.lat !== "" && b.lat !== null) { lat = num(b, "lat", "float", 25, 27.5); lng = num(b, "lng", "float", 93, 95.5); }
      else {
        const off = num(b, "offset_km", "float", ...LIM.offset_km), dir = b.offset_dir || "";
        if (off && !DIRS.includes(dir)) throw new E(400, "Say which way from the village.", "offset_dir");
        [lat, lng] = destination(VBY[v].lat, VBY[v].lng, off, dir);
      }
      const rec = {
        type: b.type, severity: classify(b.type, herd, cas), herd_size: herd, casualties: cas,
        crop_acres: round(num(b, "crop_acres", "float", ...LIM.crop_acres), 2), property_inr: num(b, "property_inr", "int", ...LIM.property_inr),
        heading, village: v, lat, lng, place: text(b, "place", 120), description: text(b, "description", LIM.description),
      };
      const files = mediaList(b.attachments);
      quota(u, files.reduce((s, m) => s + m.size, 0), now0);
      const at = now0, id = nextId("incidents");
      db.incidents.push({ id, ...rec, status: "reported", reporter_id: u.id, sample: 0, created_at: at, updated_at: at, client_id: cid, source: "app", sms_from: null });
      db.events.push({ id: nextId("events"), incident_id: id, status: "reported", note: "", user_id: u.id, at });
      for (const m of files) addAttachment(id, m, u.id, at);
      return incView(getIncident(id), u, eventsOf(id));
    }],
    ["POST", /^\/api\/incidents\/(\d+)\/attachments$/, "user", (u, b, q, id) => {
      const r = getIncident(id);
      if (!STAFF.includes(u.role) && r.reporter_id !== u.id) throw new E(403, "Only the reporter or forest staff can add to this case.");
      const have = {};
      for (const a of attsOf(r.id)) have[a.kind] = (have[a.kind] || 0) + 1;
      const m = mediaList([b], have)[0], now = clock();
      quota(u, m.size, now);
      addAttachment(r.id, m, u.id, now);
      addEvent(r.id, r.status, m.kind === "photo" ? "Added a photo" : "Added a voice note", u.id, now, null);
      return incView(r, u, eventsOf(r.id));
    }],
    ["GET", /^\/api\/attachments\/(\d+)$/, "user", (u, b, q, id) => {
      const a = db.attachments.find((x) => x.id === +id);
      if (!a) throw new E(404, "That file is no longer available.");
      const owner = db.incidents.find((i) => i.id === a.incident_id);
      if (!STAFF.includes(u.role) && owner.reporter_id !== u.id && a.user_id !== u.id) throw new E(403, "Only the reporter and forest staff can see these files.");
      return { id: a.id, kind: a.kind, mime: a.mime, size: a.size, data: a.data };
    }],
    ["PATCH", /^\/api\/incidents\/(\d+)$/, "staff", (u, b, q, id) => {
      const r = getIncident(id), status = b.status || null, note = text(b, "note", LIM.description);
      if (!status && !note) throw new E(400, "Choose a new status or write a note.", "note");
      if (status) {
        if (!(M.transitions[r.status] || []).includes(status)) throw new E(409, `A ${STL[r.status].toLowerCase()} case can't move to that status.`, "status");
        if (!M.transition_roles[status].includes(u.role)) throw new E(403, "Only a forest officer can close a case.", "status");
      }
      addEvent(r.id, status || r.status, note, u.id, clock(), status);
      return incView(r, u, eventsOf(r.id));
    }],
    ["GET", /^\/api\/incidents\/(\d+)\/villages$/, "staff", (u, b, q, id) => {
      const r = getIncident(id), km = num(q, "km", "float", 0.5, 30, 5);
      return M.villages.map((v) => ({ v, d: hav(v.lat, v.lng, r.lat, r.lng) })).filter((x) => x.d <= km)
        .map(({ v, d }) => ({ name: v.name, km: round(d, 1), dir: compass(bearing(v.lat, v.lng, r.lat, r.lng)) }))
        .sort((a, c) => a.km - c.km);
    }],
    ["GET", /^\/api\/alerts$/, "user", (u) => { const act = activeIds(); return alertsSorted().slice(0, 50).map((a) => alertView(a, u, act)); }],
    ["POST", /^\/api\/alerts$/, "staff", (u, b) => {
      if (!(b.level in ALL)) throw new E(400, "Choose an alert type.", "level");
      const message = text(b, "message", LIM.message, true);
      const vs = b.villages || [];
      if (!Array.isArray(vs) || !vs.length || vs.some((v) => !(v in VBY))) throw new E(400, "Pick at least one village.", "villages");
      let iid = b.incident_id ?? null;
      if (iid !== null) iid = getIncident(iid).id;
      const now = clock();
      if (db.alerts.filter((x) => x.user_id === u.id && !x.sample && x.sent_at >= now - HOUR).length >= ALERTS_PER_HOUR)
        throw new E(429, "That's a lot of alerts in one hour. Wait a little before sending more.");
      const a = { id: nextId("alerts"), level: b.level, message, villages: M.villages.map((v) => v.name).filter((n) => vs.includes(n)), incident_id: iid, user_id: u.id, sample: 0, sent_at: now };
      db.alerts.push(a);
      const people = db.users.filter((x) => x.active && x.sms_alerts && a.villages.includes(x.village));
      return { ...alertView(a, u, activeIds()), sms: { recipients: people.length, mode: "manual" } };
    }],
    ["GET", /^\/api\/overview$/, "user", (u) => {
      const now = clock(), home = VBY[u.village];
      const open = db.incidents.filter((r) => OPEN.includes(r.status)).sort(byCreated);
      const nearby = [];
      for (const r of open) {
        const d = hav(home.lat, home.lng, r.lat, r.lng);
        if (d <= u.radius_km) nearby.push({ ...incView(r, u), km: round(d, 1), dir: compass(bearing(home.lat, home.lng, r.lat, r.lng)) });
      }
      nearby.sort((a, b) => a.km - b.km || b.created_at - a.created_at);
      const w = activeWarnings(now)[u.village];
      return {
        village: home, radius_km: u.radius_km, nearby, warning: w ? alertView(w, u, new Set([w.id])) : null,
        open_total: open.length, reported_24h: open.filter((r) => now - r.created_at < DAY).length,
        awaiting_check: open.filter((r) => r.status === "reported").length, has_sample: db.incidents.some((r) => r.sample),
      };
    }],
    ["GET", /^\/api\/stats$/, "officer", (u, b, q) => {
      const [days, rows] = windowRows(q), resp = firstTimes("responded");
      const hours = rows.filter((r) => r.id in resp).map((r) => (resp[r.id] - r.created_at) / HOUR);
      const byV = {};
      for (const r of rows) byV[r.village] = (byV[r.village] || 0) + 1;
      const ser = {};
      for (const r of rows) ser[istDate(r.created_at)] = (ser[istDate(r.created_at)] || 0) + 1;
      const end = clock(), count = (f) => rows.filter(f).length;
      return {
        days, total: rows.length, open: count((r) => OPEN.includes(r.status)), resolved: count((r) => r.status === "resolved"),
        false_reports: count((r) => r.status === "false_report"), median_response_h: hours.length ? round(median(hours), 1) : null, responded_count: hours.length,
        by_type: M.types.map((t) => ({ key: t.key, label: t.label, count: count((r) => r.type === t.key) })),
        by_severity: M.severities.map((s) => ({ key: s.key, label: s.label, count: count((r) => r.severity === s.key) })),
        by_village: Object.entries(byV).sort((a, c) => c[1] - a[1] || (a[0] < c[0] ? -1 : 1)).map(([name, n]) => ({ name, count: n })),
        series: Array.from({ length: days }, (_, k) => istDate(end - (days - 1 - k) * DAY)).map((d) => ({ date: d, count: ser[d] || 0 })),
        crop_acres: round(rows.reduce((s, r) => s + r.crop_acres, 0), 2), property_inr: rows.reduce((s, r) => s + r.property_inr, 0), casualties: rows.reduce((s, r) => s + r.casualties, 0),
      };
    }],
    ["GET", /^\/api\/stats\/patterns$/, "officer", (u, b, q) => {
      const months = num(q, "months", "int", 0, 120, 12), cell = num(q, "cell_km", "int", 1, 5, 2);
      if (!CELLS_KM.includes(cell)) throw new E(400, "Choose a square size of 1, 2 or 5 km.", "cell_km");
      const includeSample = q.sample === "1", now = clock(), since = months ? istMonthStart(now, months - 1) : null;
      const all = db.incidents.filter((i) => since === null || i.created_at >= since).sort((a, c) => a.created_at - c.created_at || a.id - c.id);
      const rows = [];
      let sampleN = 0, falseN = 0;
      for (const r of all) {
        if (r.status === "false_report") { if (!r.sample || includeSample) falseN++; continue; }
        if (r.sample) { sampleN++; if (!includeSample) continue; }
        rows.push(r);
      }
      const types = M.types.map((t) => t.key), zero = () => Object.fromEntries(types.map((k) => [k, 0]));
      const villages = new Map(), cells = new Map();
      const byMonth = Array.from({ length: 12 }, (_, k) => ({ month: k + 1, count: 0, types: zero() }));
      const byHour = Array.from({ length: 24 }, (_, k) => ({ hour: k, count: 0, types: zero() }));
      let night = 0;
      for (const r of rows) {
        const [, month, hr] = istParts(r.created_at), w = WEIGHT[r.severity];
        if (!villages.has(r.village)) villages.set(r.village, { name: r.village, count: 0, score: 0, night: 0, types: zero(), last_at: 0 });
        const v = villages.get(r.village);
        v.count++; v.score += w; v.types[r.type]++; v.last_at = Math.max(v.last_at, r.created_at);
        for (const bk of [byMonth[month - 1], byHour[hr]]) { bk.count++; bk.types[r.type]++; }
        if (isNight(hr)) { night++; v.night++; }
        const [e, n] = utm(r.lat, r.lng), key = [floorDiv(e, cell * 1000) * cell, floorDiv(n, cell * 1000) * cell];
        if (!cells.has(key.join())) cells.set(key.join(), { e: key[0], n: key[1], count: 0, score: 0 });
        const c = cells.get(key.join());
        c.count++; c.score += w;
      }
      const sum = (xs) => xs.reduce((s2, r) => s2 + WEIGHT[r.severity], 0);
      return {
        months, since, until: now, include_sample: includeSample, sample_reports: sampleN, false_reports: falseN,
        total: rows.length, score: sum(rows), first_at: rows.length ? rows[0].created_at : null, weights: WEIGHT,
        night: { from_hour: NIGHT_FROM, to_hour: NIGHT_TO, count: night, day_count: rows.length - night },
        types: M.types.map((t) => ({ key: t.key, label: t.label, count: rows.filter((r) => r.type === t.key).length, score: sum(rows.filter((r) => r.type === t.key)) })),
        villages: [...villages.values()].sort((a, c) => c.score - a.score || c.count - a.count || (a.name < c.name ? -1 : a.name > c.name ? 1 : 0)),
        months_of_year: byMonth, hours: byHour, cell_km: cell,
        cells: [...cells.values()].sort((a, c) => c.score - a.score || c.count - a.count || a.e - c.e || a.n - c.n),
      };
    }],
    ["GET", /^\/api\/export\.csv$/, "officer", (u, b, q) => {
      const [, rows] = windowRows(q), resp = firstTimes("responded");
      const lines = [["report_no", "reported_ist", "type", "severity", "status", "village", "lat", "lng", "herd_size", "casualties", "crop_acres", "property_inr", "heading", "place", "response_hours", "photos", "voice_notes"]];
      for (const r of [...rows].reverse()) {
        const rh = r.id in resp ? pyNum(round((resp[r.id] - r.created_at) / HOUR, 1)) : "";
        lines.push([ref(r.id, r.created_at), istStamp(r.created_at), r.type, r.severity, r.status, r.village, pyNum(r.lat), pyNum(r.lng), r.herd_size, r.casualties, pyNum(r.crop_acres), r.property_inr, r.heading, cell(r.place), rh, attsOf(r.id).filter((a) => a.kind === "photo").length, attsOf(r.id).filter((a) => a.kind === "voice").length]);
      }
      return { csv: lines.map((l) => l.map(csvField).join(",")).join("\n") + "\n" };
    }],
    ["DELETE", /^\/api\/sample$/, "officer", () => {
      const gone = new Set(db.incidents.filter((r) => r.sample).map((r) => r.id));
      db.alerts = db.alerts.filter((a) => !a.sample).map((a) => (gone.has(a.incident_id) ? { ...a, incident_id: null } : a));
      db.incidents = db.incidents.filter((r) => !r.sample);
      db.events = db.events.filter((e) => !gone.has(e.incident_id));
      db.attachments = db.attachments.filter((a) => !gone.has(a.incident_id));
      return { ok: true };
    }],
  ];

  function handle(method, path, query, bodyText, auth) {
    const q = Object.fromEntries(new URLSearchParams(query || ""));
    try {
      let pathMatched = false;
      for (const [m, re, level, fn] of routes) {
        const match = path.match(re);
        if (!match) continue;
        pathMatched = true;
        if (m !== method) continue;
        const token = String(auth || "").replace(/^Bearer /, "").trim();
        let s = token && db.sessions.find((x) => x.token === token);
        const nowA = clock();
        if (s) {
          const su = userById(s.user_id);
          if (nowA - s.seen > SESSION_IDLE || nowA - s.created > SESSION_MAX || !su.active) {
            db.sessions = db.sessions.filter((x) => x !== s);
            if (level) throw new E(401, su.active ? "Your sign-in has expired. Sign in again." : "This account is switched off. Contact the forest office.");
            s = null;
          } else if (nowA - s.seen > 600000) s.seen = nowA;
        }
        const user = s ? { ...userById(s.user_id), _token: token } : null;
        if (user && mustChange(user) && level && !/^\/api\/(me|me\/pin|me\/password|me\/logout-all|auth\/logout)$/.test(path)) {
          if (needsPassword(user)) throw new E(403, "Choose a new password first.", "password");
          throw new E(403, "Choose a new PIN first.", "pin");
        }
        if (level) {
          if (!user) throw new E(401, "Sign in to continue.");
          if (level === "staff" && !STAFF.includes(user.role)) throw new E(403, "Only forest staff can do this.");
          if (level === "officer" && user.role !== "officer") throw new E(403, "Only forest officers can do this.");
        }
        let body = {};
        if (["POST", "PATCH", "PUT"].includes(method) && bodyText) {
          try { body = JSON.parse(bodyText); } catch { throw new E(400, "Request body must be JSON."); }
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new E(400, "Request body must be a JSON object.");
        }
        const out = fn(user, body, q, ...match.slice(1));
        if (out && out.csv !== undefined) return { status: 200, type: "text/csv; charset=utf-8", body: out.csv };
        return { status: 200, type: "application/json", body: JSON.stringify(out) };
      }
      throw pathMatched ? new E(405, "Method not allowed.") : new E(404, "Not found.");
    } catch (e) {
      if (!(e instanceof E)) throw e;
      return { status: e.status, type: "application/json", body: JSON.stringify({ error: e.message, field: e.field }) };
    }
  }
  return { handle };
}
