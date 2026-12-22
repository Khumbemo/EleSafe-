"""SQLite storage. One connection, guarded by a lock for the threaded server."""

from __future__ import annotations

import json
import sqlite3
import threading
import time

from . import domain
from .security import SERVER_ITERATIONS, hash_pin

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    village TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'villager',
    radius_km REAL NOT NULL DEFAULT 5,
    pin_hash TEXT NOT NULL,
    sample INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    severity TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'reported',
    herd_size INTEGER NOT NULL DEFAULT 0,
    casualties INTEGER NOT NULL DEFAULT 0,
    crop_acres REAL NOT NULL DEFAULT 0,
    property_inr INTEGER NOT NULL DEFAULT 0,
    heading TEXT NOT NULL DEFAULT '',
    village TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    place TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    sample INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS incidents_created ON incidents(created_at);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_incident ON events(incident_id);
CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY,
    incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_incident ON attachments(incident_id);
CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY,
    level TEXT NOT NULL,
    message TEXT NOT NULL,
    villages TEXT NOT NULL,
    incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    sample INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS villages (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (
    id INTEGER PRIMARY KEY,
    phone TEXT NOT NULL,
    ip TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_attempts_phone ON login_attempts(phone, at);
CREATE INDEX IF NOT EXISTS login_attempts_ip ON login_attempts(ip, at);
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,              -- 'alert', 'otp' or 'reply' (answer to an SMS report)
    phone TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,            -- queued, sent, failed, manual
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    alert_id INTEGER REFERENCES alerts(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ip TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, next_try);
CREATE TABLE IF NOT EXISTS otps (
    phone TEXT NOT NULL,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (phone, purpose)
);
CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    village TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,  -- SHA-256 of the device key; the key itself is never stored
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_ip TEXT NOT NULL DEFAULT '',
    firmware TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sms_inbound (
    id INTEGER PRIMARY KEY,
    phone TEXT NOT NULL,
    text_hash TEXT NOT NULL,         -- SHA-256 of the normalised text, to spot provider resends
    result TEXT NOT NULL,            -- report, help, limited
    incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sms_inbound_phone ON sms_inbound(phone, at);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL
);
"""

# Columns added after the first release; migrate() adds any that are missing.
MIGRATIONS = [
    ("users", "phone_verified", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "must_change_pin", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "active", "INTEGER NOT NULL DEFAULT 1"),
    ("users", "sms_alerts", "INTEGER NOT NULL DEFAULT 1"),
    ("users", "secret_kind", "TEXT NOT NULL DEFAULT 'pin'"),  # 'pin' or 'password' (forest officers)
    ("sessions", "last_seen", "INTEGER NOT NULL DEFAULT 0"),
    ("incidents", "client_id", "TEXT"),
    ("incidents", "source", "TEXT NOT NULL DEFAULT 'app'"),  # 'app' or 'sms'
    ("incidents", "sms_from", "TEXT"),                       # sender's number, for SMS reports
]

DEMO_ACCOUNTS = [
    {"name": "Yanbeni Ezung", "phone": "9000000001", "pin": "1111", "village": "Wozhuro", "role": "villager"},
    {"name": "Guard Renthung", "phone": "9000000002", "pin": "2222", "village": "Baghty", "role": "guard"},
    # Officers sign in with a password (see passwords.py); this one is public, demo only.
    {"name": "Officer Kikon", "phone": "9000000003", "password": "mango rain over doyang", "village": "Wokha Town", "role": "officer"},
]


def now_ms() -> int:
    return int(time.time() * 1000)


class Store:
    def __init__(self, path: str = ":memory:", pin_iterations: int = SERVER_ITERATIONS):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        if path != ":memory:":
            self.db.execute("PRAGMA journal_mode = WAL")
        self.lock = threading.RLock()
        self.pin_iterations = pin_iterations
        self.migrate()

    def migrate(self):
        """Create missing tables and columns; safe to run on every start."""
        with self.lock:
            self.db.executescript(SCHEMA)
            for table, col, ddl in MIGRATIONS:
                have = {r[1] for r in self.db.execute(f"PRAGMA table_info({table})")}
                if col not in have:
                    self.db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")
            self.db.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS incidents_client ON incidents(reporter_id, client_id) WHERE client_id IS NOT NULL"
            )
            self.db.execute("UPDATE sessions SET last_seen = created_at WHERE last_seen = 0")
            if not self.db.execute("SELECT 1 FROM villages LIMIT 1").fetchone():
                for v in domain.VILLAGES:
                    self.db.execute(
                        "INSERT INTO villages (name, lat, lng, verified, source, active, updated_at) VALUES (?,?,?,?,?,1,?)",
                        (v["name"], v["lat"], v["lng"], int(v["verified"]), v["source"], now_ms()),
                    )
            self.db.commit()

    # -- helpers ---------------------------------------------------------
    def one(self, sql: str, args=()) -> dict | None:
        with self.lock:
            row = self.db.execute(sql, args).fetchone()
        return dict(row) if row else None

    def all(self, sql: str, args=()) -> list[dict]:
        with self.lock:
            return [dict(r) for r in self.db.execute(sql, args).fetchall()]

    def run(self, sql: str, args=()) -> int:
        with self.lock, self.db:
            return self.db.execute(sql, args).lastrowid

    # -- villages ---------------------------------------------------------
    @staticmethod
    def _village_row(r):
        return {**r, "verified": bool(r["verified"]), "active": bool(r["active"])}

    def villages(self, include_inactive=False) -> list[dict]:
        where = "" if include_inactive else "WHERE active = 1"
        return [self._village_row(r) for r in self.all(f"SELECT * FROM villages {where} ORDER BY id")]

    def village(self, name) -> dict | None:
        r = self.one("SELECT * FROM villages WHERE name = ?", (name,))
        return self._village_row(r) if r else None

    def village_by_id(self, vid) -> dict | None:
        r = self.one("SELECT * FROM villages WHERE id = ?", (vid,))
        return self._village_row(r) if r else None

    def add_village(self, name, lat, lng, verified, source, at) -> int:
        return self.run(
            "INSERT INTO villages (name, lat, lng, verified, source, active, updated_at) VALUES (?,?,?,?,?,1,?)",
            (name, lat, lng, int(verified), source, at),
        )

    def update_village(self, vid, fields: dict, at):
        if fields:
            fields = {k: int(v) if isinstance(v, bool) else v for k, v in fields.items()}
            cols = ", ".join(f"{k} = ?" for k in fields)
            self.run(f"UPDATE villages SET {cols}, updated_at = ? WHERE id = ?", (*fields.values(), at, vid))

    def village_usage(self) -> dict[str, dict]:
        out: dict[str, dict] = {}
        for r in self.all("SELECT village, COUNT(*) AS n FROM users GROUP BY village"):
            out.setdefault(r["village"], {})["people"] = r["n"]
        for r in self.all("SELECT village, COUNT(*) AS n FROM incidents GROUP BY village"):
            out.setdefault(r["village"], {})["incidents"] = r["n"]
        return out

    # -- users -----------------------------------------------------------
    def create_user(self, name, phone, village, pin, role="villager", sample=0, at=None, phone_verified=0,
                    kind="pin", must_change=False) -> dict:
        """`pin` is the sign-in secret: a PIN, or a password when kind='password'."""
        uid = self.run(
            "INSERT INTO users (name, phone, village, role, pin_hash, sample, created_at, phone_verified, secret_kind, must_change_pin)"
            " VALUES (?,?,?,?,?,?,?,?,?,?)",
            (name, phone, village, role, hash_pin(pin, self.pin_iterations), sample, at or now_ms(), int(phone_verified),
             kind, int(must_change)),
        )
        return self.user(uid)

    def set_pin(self, uid, pin, must_change=False, kind="pin"):
        """Store a new sign-in secret (kind 'pin' or 'password')."""
        self.run("UPDATE users SET pin_hash = ?, must_change_pin = ?, secret_kind = ? WHERE id = ?",
                 (hash_pin(pin, self.pin_iterations), int(must_change), kind, uid))

    def search_users(self, q="", role="", limit=100) -> list[dict]:
        where, args = ["1=1"], []
        if q:
            where.append("(name LIKE ? OR phone LIKE ?)")
            args += [f"%{q}%", f"%{q}%"]
        if role:
            where.append("role = ?")
            args.append(role)
        return self.all(
            f"""SELECT u.*, (SELECT MAX(last_seen) FROM sessions s WHERE s.user_id = u.id) AS last_seen
                FROM users u WHERE {' AND '.join(where)} ORDER BY u.name COLLATE NOCASE LIMIT ?""",
            (*args, limit),
        )

    def count_officers(self) -> int:
        return self.one("SELECT COUNT(*) AS n FROM users WHERE role = 'officer' AND active = 1")["n"]

    def user(self, uid) -> dict | None:
        return self.one("SELECT * FROM users WHERE id = ?", (uid,))

    def user_by_phone(self, phone) -> dict | None:
        return self.one("SELECT * FROM users WHERE phone = ?", (phone,))

    def user_by_token(self, token) -> dict | None:
        """The user, plus the session's created_at/last_seen as _session_*."""
        return self.one(
            """SELECT u.*, s.created_at AS _session_created, s.last_seen AS _session_seen
               FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?""",
            (token,),
        )

    def add_session(self, token, uid, at=None):
        t = at or now_ms()
        self.run("INSERT INTO sessions (token, user_id, created_at, last_seen) VALUES (?,?,?,?)", (token, uid, t, t))

    def touch_session(self, token, at):
        self.run("UPDATE sessions SET last_seen = ? WHERE token = ?", (at, token))

    def drop_session(self, token):
        self.run("DELETE FROM sessions WHERE token = ?", (token,))

    def drop_sessions(self, uid, keep_token=None):
        self.run("DELETE FROM sessions WHERE user_id = ? AND token IS NOT ?", (uid, keep_token))

    def prune_sessions(self, idle_before, created_before):
        self.run("DELETE FROM sessions WHERE last_seen < ? OR created_at < ?", (idle_before, created_before))

    # -- sign-in attempts ----------------------------------------------------
    def add_failed_login(self, phone, ip, at):
        self.run("INSERT INTO login_attempts (phone, ip, at) VALUES (?,?,?)", (phone, ip, at))

    def failed_logins(self, since, phone=None, ip=None) -> list[int]:
        where, args = ["at >= ?"], [since]
        if phone is not None:
            where.append("phone = ?"); args.append(phone)
        if ip is not None:
            where.append("ip = ?"); args.append(ip)
        return [r["at"] for r in self.all(f"SELECT at FROM login_attempts WHERE {' AND '.join(where)} ORDER BY at", args)]

    def clear_failed_logins(self, phone):
        self.run("DELETE FROM login_attempts WHERE phone = ?", (phone,))

    def prune_failed_logins(self, before):
        self.run("DELETE FROM login_attempts WHERE at < ?", (before,))

    # -- one-time codes ----------------------------------------------------
    def set_otp(self, phone, purpose, code_hash, expires_at):
        self.run("INSERT OR REPLACE INTO otps (phone, purpose, code_hash, expires_at, attempts) VALUES (?,?,?,?,0)",
                 (phone, purpose, code_hash, expires_at))

    def otp(self, phone, purpose) -> dict | None:
        return self.one("SELECT * FROM otps WHERE phone = ? AND purpose = ?", (phone, purpose))

    def bump_otp(self, phone, purpose):
        self.run("UPDATE otps SET attempts = attempts + 1 WHERE phone = ? AND purpose = ?", (phone, purpose))

    def drop_otp(self, phone, purpose):
        self.run("DELETE FROM otps WHERE phone = ? AND purpose = ?", (phone, purpose))

    # -- outbox (SMS) ------------------------------------------------------
    def queue_messages(self, rows: list[tuple]):
        """rows: (kind, phone, body, status, alert_id, user_id, ip, created_at)"""
        with self.lock, self.db:
            self.db.executemany(
                "INSERT INTO outbox (kind, phone, body, status, alert_id, user_id, ip, created_at) VALUES (?,?,?,?,?,?,?,?)", rows
            )

    def due_messages(self, now, limit=20) -> list[dict]:
        return self.all("SELECT * FROM outbox WHERE status = 'queued' AND next_try <= ? ORDER BY id LIMIT ?", (now, limit))

    def mark_message(self, mid, status, at, error="", next_try=0):
        self.run(
            """UPDATE outbox SET status = ?, attempts = attempts + 1, error = ?, next_try = ?,
               sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END WHERE id = ?""",
            (status, error[:300], next_try, status, at, mid),
        )

    def set_message_status(self, ids, status, at, only_from=("manual", "failed")):
        marks = ",".join("?" * len(only_from))
        qs = ",".join("?" * len(ids))
        with self.lock, self.db:
            cur = self.db.execute(
                f"""UPDATE outbox SET status = ?, next_try = 0,
                    sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END
                    WHERE kind IN ('alert', 'reply') AND id IN ({qs}) AND status IN ({marks})""",
                (status, status, at, *ids, *only_from),
            )
            return cur.rowcount

    def alert_messages(self, limit_alerts=30) -> list[dict]:
        return self.all(
            """SELECT o.id, o.phone, o.status, o.error, o.alert_id, o.sent_at, o.created_at, o.body,
                      u.name AS user_name, u.village AS user_village
               FROM outbox o LEFT JOIN users u ON u.id = o.user_id
               WHERE o.kind = 'alert' AND o.alert_id IN (SELECT id FROM alerts ORDER BY sent_at DESC LIMIT ?)
               ORDER BY o.alert_id DESC, u.village, u.name""",
            (limit_alerts,),
        )

    def otp_messages_since(self, since, phone=None, ip=None) -> int:
        where, args = ["kind = 'otp' AND created_at >= ?"], [since]
        if phone is not None:
            where.append("phone = ?"); args.append(phone)
        if ip is not None:
            where.append("ip = ?"); args.append(ip)
        return self.one(f"SELECT COUNT(*) AS n FROM outbox WHERE {' AND '.join(where)}", args)["n"]

    def outbox_counts(self) -> dict:
        return {r["status"]: r["n"] for r in self.all("SELECT status, COUNT(*) AS n FROM outbox WHERE kind IN ('alert', 'reply') GROUP BY status")}

    def reply_messages(self, limit=50) -> list[dict]:
        return self.all(
            """SELECT o.id, o.phone, o.status, o.error, o.sent_at, o.created_at, o.body, u.name AS user_name
               FROM outbox o LEFT JOIN users u ON u.id = o.user_id
               WHERE o.kind = 'reply' ORDER BY o.id DESC LIMIT ?""",
            (limit,),
        )

    def alert_recipients(self, villages) -> list[dict]:
        qs = ",".join("?" * len(villages))
        return self.all(
            f"SELECT id, phone, village FROM users WHERE active = 1 AND sms_alerts = 1 AND village IN ({qs}) ORDER BY id",
            villages,
        )

    # -- warning devices (sirens, lights) ------------------------------------
    def devices(self) -> list[dict]:
        return self.all("SELECT * FROM devices ORDER BY village COLLATE NOCASE, name COLLATE NOCASE, id")

    def device(self, did) -> dict | None:
        return self.one("SELECT * FROM devices WHERE id = ?", (did,))

    def device_by_hash(self, token_hash) -> dict | None:
        return self.one("SELECT * FROM devices WHERE token_hash = ?", (token_hash,))

    def add_device(self, name, village, token_hash, at) -> int:
        return self.run("INSERT INTO devices (name, village, token_hash, active, created_at) VALUES (?,?,?,1,?)",
                        (name, village, token_hash, at))

    def update_device(self, did, fields: dict):
        if fields:
            fields = {k: int(v) if isinstance(v, bool) else v for k, v in fields.items()}
            cols = ", ".join(f"{k} = ?" for k in fields)
            self.run(f"UPDATE devices SET {cols} WHERE id = ?", (*fields.values(), did))

    def delete_device(self, did):
        self.run("DELETE FROM devices WHERE id = ?", (did,))

    # -- text messages received (SMS reports) --------------------------------
    def add_sms_inbound(self, phone, text_hash, result, incident_id, at):
        self.run("INSERT INTO sms_inbound (phone, text_hash, result, incident_id, at) VALUES (?,?,?,?,?)",
                 (phone, text_hash, result, incident_id, at))

    def sms_inbound_since(self, phone, since, text_hash=None, results=None) -> list[dict]:
        where, args = ["phone = ?", "at >= ?"], [phone, since]
        if text_hash is not None:
            where.append("text_hash = ?"); args.append(text_hash)
        if results:
            where.append(f"result IN ({','.join('?' * len(results))})"); args += list(results)
        return self.all(f"SELECT * FROM sms_inbound WHERE {' AND '.join(where)} ORDER BY id DESC", args)

    def sms_inbound_stats(self, since) -> dict:
        r = self.one("SELECT COUNT(*) AS n FROM sms_inbound WHERE at >= ?", (since,))
        last = self.one("SELECT MAX(at) AS at FROM sms_inbound")
        return {"received_24h": r["n"], "last_at": last["at"]}

    def count_sms_reports_since(self, phone, since) -> int:
        return self.one("SELECT COUNT(*) AS n FROM incidents WHERE sms_from = ? AND created_at >= ? AND sample = 0", (phone, since))["n"]

    # -- audit log and limits ------------------------------------------------
    def audit(self, uid, action, detail, at):
        self.run("INSERT INTO audit (user_id, action, detail, at) VALUES (?,?,?,?)", (uid, action, detail[:300], at))

    def audit_log(self, limit=40) -> list[dict]:
        return self.all(
            "SELECT a.*, u.name AS user_name FROM audit a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?", (limit,)
        )

    def count_since(self, table, col, uid, since) -> int:
        time_col = {"incidents": "created_at", "alerts": "sent_at"}[table]
        # sample (demo) rows never count towards anyone's limit
        return self.one(f"SELECT COUNT(*) AS n FROM {table} WHERE {col} = ? AND {time_col} >= ? AND sample = 0", (uid, since))["n"]

    def upload_bytes_since(self, uid, since) -> int:
        return self.one("SELECT COALESCE(SUM(size), 0) AS n FROM attachments WHERE user_id = ? AND created_at >= ?", (uid, since))["n"]

    def incident_by_client_id(self, uid, client_id) -> dict | None:
        return self.one("SELECT * FROM incidents WHERE reporter_id = ? AND client_id = ?", (uid, client_id))

    def sizes(self) -> dict:
        page = self.one("PRAGMA page_size")
        pages = self.one("PRAGMA page_count")
        return {
            "db_bytes": list(page.values())[0] * list(pages.values())[0],
            "media_bytes": self.one("SELECT COALESCE(SUM(size), 0) AS n FROM attachments")["n"],
            "users": self.one("SELECT COUNT(*) AS n FROM users")["n"],
            "incidents": self.one("SELECT COUNT(*) AS n FROM incidents")["n"],
        }

    def backup(self, path: str):
        """Consistent copy of the live database (SQLite online backup)."""
        import sqlite3 as _sq
        dest = _sq.connect(path)
        try:
            with self.lock:
                self.db.backup(dest)
        finally:
            dest.close()

    def update_user(self, uid, fields: dict) -> dict:
        if fields:
            cols = ", ".join(f"{k} = ?" for k in fields)
            self.run(f"UPDATE users SET {cols} WHERE id = ?", (*fields.values(), uid))
        return self.user(uid)

    # -- incidents -------------------------------------------------------
    def add_attachment(self, iid, kind, mime, data: bytes, uid, at, cur=None) -> int:
        args = (iid, kind, mime, len(data), data, uid, at)
        sql = "INSERT INTO attachments (incident_id, kind, mime, size, data, user_id, created_at) VALUES (?,?,?,?,?,?,?)"
        if cur is not None:
            return cur.execute(sql, args).lastrowid
        return self.run(sql, args)

    def attachments(self, iid) -> list[dict]:
        return self.all(
            "SELECT id, kind, mime, size, user_id, created_at FROM attachments WHERE incident_id = ? ORDER BY id", (iid,)
        )

    def attachment(self, aid) -> dict | None:
        return self.one("SELECT * FROM attachments WHERE id = ?", (aid,))

    def media_counts(self) -> dict[int, dict]:
        rows = self.all("SELECT incident_id, kind, COUNT(*) AS n FROM attachments GROUP BY incident_id, kind")
        out: dict[int, dict] = {}
        for r in rows:
            out.setdefault(r["incident_id"], {})[r["kind"]] = r["n"]
        return out

    def add_incident(self, data: dict, reporter_id, at: int, sample=0, media=()) -> int:
        with self.lock, self.db:
            cur = self.db.execute(
                """INSERT INTO incidents (type, severity, status, herd_size, casualties, crop_acres,
                   property_inr, heading, village, lat, lng, place, description, reporter_id, sample,
                   created_at, updated_at, client_id, source, sms_from) VALUES (?,?,'reported',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    data["type"], data["severity"], data["herd_size"], data["casualties"],
                    data["crop_acres"], data["property_inr"], data["heading"], data["village"],
                    data["lat"], data["lng"], data["place"], data["description"], reporter_id,
                    sample, at, at, data.get("client_id"), data.get("source", "app"), data.get("sms_from"),
                ),
            )
            iid = cur.lastrowid
            self.db.execute(
                "INSERT INTO events (incident_id, status, note, user_id, at) VALUES (?,?,?,?,?)",
                (iid, "reported", "", reporter_id, at),
            )
            for kind, mime, blob in media:
                self.add_attachment(iid, kind, mime, blob, reporter_id, at, cur=self.db)
        return iid

    def incident(self, iid) -> dict | None:
        return self.one("SELECT * FROM incidents WHERE id = ?", (iid,))

    def incidents(self, where="1=1", args=(), limit=500) -> list[dict]:
        return self.all(
            f"SELECT * FROM incidents WHERE {where} ORDER BY created_at DESC, id DESC LIMIT ?", (*args, limit)
        )

    def pattern_incidents(self, since=None) -> list[dict]:
        """The columns the officers' pattern charts need, oldest first; `since` None = all time."""
        where, args = ("created_at >= ?", (since,)) if since is not None else ("1=1", ())
        return self.all(
            f"""SELECT id, type, severity, status, village, lat, lng, sample, created_at FROM incidents
                WHERE {where} ORDER BY created_at, id""",
            args,
        )

    def events(self, iid) -> list[dict]:
        return self.all(
            """SELECT e.*, u.name AS user_name, u.role AS user_role FROM events e
               LEFT JOIN users u ON u.id = e.user_id WHERE incident_id = ? ORDER BY at, e.id""",
            (iid,),
        )

    def first_event_times(self, status) -> dict[int, int]:
        rows = self.all("SELECT incident_id, MIN(at) AS at FROM events WHERE status = ? GROUP BY incident_id", (status,))
        return {r["incident_id"]: r["at"] for r in rows}

    def add_event(self, iid, status, note, uid, at, new_status=None):
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO events (incident_id, status, note, user_id, at) VALUES (?,?,?,?,?)",
                (iid, status, note, uid, at),
            )
            if new_status:
                self.db.execute("UPDATE incidents SET status = ?, updated_at = ? WHERE id = ?", (new_status, at, iid))
            else:
                self.db.execute("UPDATE incidents SET updated_at = ? WHERE id = ?", (at, iid))

    # -- alerts ----------------------------------------------------------
    def add_alert(self, level, message, villages, incident_id, uid, at, sample=0) -> int:
        return self.run(
            "INSERT INTO alerts (level, message, villages, incident_id, user_id, sample, sent_at) VALUES (?,?,?,?,?,?,?)",
            (level, message, json.dumps(villages), incident_id, uid, sample, at),
        )

    def alerts(self, limit=50) -> list[dict]:
        rows = self.all(
            """SELECT a.*, u.name AS user_name FROM alerts a LEFT JOIN users u ON u.id = a.user_id
               ORDER BY sent_at DESC, a.id DESC LIMIT ?""",
            (limit,),
        )
        for r in rows:
            r["villages"] = json.loads(r["villages"])
        return rows

    # -- sample data -----------------------------------------------------
    def is_empty(self) -> bool:
        return self.one("SELECT COUNT(*) AS n FROM users")["n"] == 0

    def clear_sample(self):
        with self.lock, self.db:
            self.db.execute("DELETE FROM alerts WHERE sample = 1")
            self.db.execute("DELETE FROM incidents WHERE sample = 1")

    def seed(self, at: int | None = None):
        """Demo accounts, a month of example incidents and a year of older closed
        ones (for the officers' pattern charts), all flagged sample."""
        t = at or now_ms()
        H, D = domain.HOUR_MS, domain.DAY_MS
        users = {
            a["role"]: self.create_user(a["name"], a["phone"], a["village"], a.get("pin") or a["password"], a["role"], 1,
                                        t - 40 * D, phone_verified=1, kind="password" if "password" in a else "pin")
            for a in DEMO_ACCOUNTS
        }
        vil, guard, officer = users["villager"]["id"], users["guard"]["id"], users["officer"]["id"]
        # (ago, type, herd, casualties, acres, inr, village, km, dir, heading, place, history)
        # history: (status, hours after report, by, note)
        rows = [
            (0.7 * H, "herd_movement", 12, 0, 0, 0, "Tening", 1.2, "E", "E", "Ridge road above the school", []),
            (2 * H, "crop_raid", 6, 0, 1.5, 0, "Wozhuro", 0.8, "SE", "N", "Paddy fields below the village", [("verified", 0.6, "g", "Fresh dung and footprints found.")]),
            (7 * H, "sighting", 5, 0, 0, 0, "Sanis", 1.5, "S", "", "Doyang river bank", [("verified", 1.1, "g", "")]),
            (1.2 * D, "property_damage", 3, 0, 0.5, 45000, "Ralan", 0.4, "W", "S", "Granary hut at the field edge", [("verified", 1.5, "g", ""), ("responded", 3.0, "g", "Team with torches and drums sent.")]),
            (3 * D, "injury", 1, 1, 0, 0, "Longsa", 2.0, "N", "", "Path to the jhum field", [("verified", 0.5, "o", ""), ("responded", 1.2, "o", "Patient taken to Wokha district hospital.")]),
            (5 * D, "crop_raid", 4, 0, 0.6, 0, "Baghty", 0.5, "NE", "W", "Maize plots near the stream", [("verified", 2.0, "g", ""), ("responded", 5.0, "g", ""), ("resolved", 30, "o", "Claim form issued.")]),
            (8 * D, "crop_raid", 2, 0, 0.8, 0, "Englan", 0.7, "E", "", "Terraced paddy", [("verified", 3.0, "g", ""), ("responded", 6.5, "g", ""), ("resolved", 48, "o", "")]),
            (11 * D, "sighting", 1, 0, 0, 0, "Wosanda", 1.0, "SW", "", "Forest edge", [("false_report", 4.0, "g", "Tracks were a buffalo's.")]),
            (14 * D, "crop_raid", 7, 0, 3.0, 12000, "Baghty", 1.0, "S", "SW", "Paddy and fence", [("verified", 1.0, "g", ""), ("responded", 2.5, "g", ""), ("resolved", 72, "o", "Compensation recommended.")]),
            (17 * D, "herd_movement", 9, 0, 0, 0, "Tening", 2.5, "W", "N", "Crossing the state road", [("verified", 0.8, "g", ""), ("responded", 1.6, "g", ""), ("resolved", 20, "o", "")]),
            (21 * D, "property_damage", 2, 0, 0, 30000, "Wozhuro", 0.3, "N", "", "Water tank and fence", [("verified", 4.0, "g", ""), ("responded", 9.0, "g", ""), ("resolved", 96, "o", "")]),
            (26 * D, "crop_raid", 5, 0, 2.0, 0, "Ralan", 0.9, "E", "", "Banana grove", [("verified", 2.2, "g", ""), ("responded", 4.0, "g", ""), ("resolved", 60, "o", "")]),
            (45 * D, "sighting", 3, 0, 0, 0, "Bhandari", 1.0, "S", "", "Tea garden edge", [("verified", 1.0, "g", ""), ("responded", 3.0, "g", ""), ("resolved", 24, "o", "")]),
        ]
        by = {"g": guard, "o": officer}
        ids = []
        for ago, kind, herd, cas, acres, inr, village, km, d, heading, place, history in rows:
            v = self.village(village)
            lat, lng = domain.destination(v["lat"], v["lng"], km, d)
            created = int(t - ago)
            iid = self.add_incident(
                {
                    "type": kind, "severity": domain.classify_severity(kind, herd, cas),
                    "herd_size": herd, "casualties": cas, "crop_acres": acres, "property_inr": inr,
                    "heading": heading, "village": village, "lat": lat, "lng": lng,
                    "place": place, "description": "",
                },
                vil, created, sample=1,
            )
            ids.append(iid)
            for status, hours, who, note in history:
                self.add_event(iid, status, note, by[who], int(created + hours * H), new_status=status)
        self._seed_history(t, by)
        self.add_alert(
            "warning",
            "Herd of about 12 elephants moving east from Tening along the ridge road. Keep away from fields after dark.",
            ["Tening", "Baghty", "Wozhuro"], ids[0], guard, int(t - 0.6 * H), sample=1,
        )
        self.add_alert("info", "Forest guards are patrolling Sanis and Ralan tonight.", ["Sanis", "Ralan"], None, officer, int(t - 5 * H), sample=1)
        self.add_alert("all_clear", "The herd near Englan has moved back into the reserve forest.", ["Englan"], ids[6], officer, int(t - 6 * D), sample=1)

    def _seed_history(self, t: int, by: dict):
        """About 70 older, closed sample reports spread over the past year (46 to 364
        days back), so hotspots, seasons and night-time patterns show in the demo.
        Deterministic for a given `t`. More crop raids while paddy ripens
        (Aug-Nov) and mostly after dark; a few villages see most of them. No
        reporter: they stand for villagers who are not demo accounts."""
        H, D = domain.HOUR_MS, domain.DAY_MS
        x = [20261120]

        def rnd() -> float:
            x[0] = (x[0] * 1103515245 + 12345) % 2**31
            return x[0] / 2**31

        def pick(weights: dict):
            r, acc = rnd() * sum(weights.values()), 0.0
            for k, w in weights.items():
                acc += w
                if r < acc:
                    return k
            return k

        month_w = {1: 2, 2: 1, 3: 1, 4: 2, 5: 3, 6: 4, 7: 6, 8: 7, 9: 9, 10: 10, 11: 8, 12: 3}
        village_w = {"Baghty": 9, "Ralan": 7, "Wozhuro": 6, "Tening": 6, "Sanis": 4, "Englan": 3,
                     "Longsa": 3, "Wosanda": 2, "Bhandari": 2, "Wokha Town": 1}
        type_w = {"crop_raid": 11, "sighting": 4, "herd_movement": 3, "property_damage": 2, "injury": 1}
        night = [19, 20, 21, 21, 22, 22, 23, 23, 0, 0, 1, 1, 2, 3, 4, 5, 18, 17]
        day = [5, 6, 6, 7, 8, 9, 10, 14, 16, 17, 17, 18, 18, 19, 20, 21]
        hours = {"crop_raid": night, "property_damage": night, "injury": [5, 6, 18, 19, 20], "sighting": day, "herd_movement": day}
        places = {"crop_raid": ["Paddy fields", "Maize plots", "Jhum field", "Banana grove"],
                  "property_damage": ["Granary hut", "Field hut and fence", "Water tank"],
                  "injury": ["Footpath to the fields"], "sighting": ["Forest edge", "River bank"],
                  "herd_movement": ["Ridge road", "Crossing the state road"]}
        made = 0
        while made < 70:
            ago = 46 + int(rnd() * 319)
            noon = t - ago * D
            if rnd() * 10 >= month_w[domain.ist_month_hour(noon)[1]]:
                continue
            kind, village = pick(type_w), pick(village_w)
            hour = hours[kind][int(rnd() * len(hours[kind]))]
            midnight = noon - (noon + 19_800_000) % D
            created = midnight + hour * H + int(rnd() * 60) * 60_000
            herd = 1 + int(rnd() * 12)
            cas = 1 if kind == "injury" else 0
            v = self.village(village)
            lat, lng = domain.destination(v["lat"], v["lng"], round(0.3 + rnd() * 2.2, 1), domain.DIRECTIONS[int(rnd() * 8)])
            iid = self.add_incident(
                {
                    "type": kind, "severity": domain.classify_severity(kind, herd, cas),
                    "herd_size": herd, "casualties": cas,
                    "crop_acres": round(0.2 + rnd() * 2.8, 1) if kind == "crop_raid" else 0,
                    "property_inr": [8000, 15000, 25000, 40000][int(rnd() * 4)] if kind == "property_damage" else 0,
                    "heading": "", "village": village, "lat": lat, "lng": lng,
                    "place": places[kind][int(rnd() * len(places[kind]))], "description": "",
                },
                None, created, sample=1,
            )
            if kind == "sighting" and rnd() < 0.25:
                self.add_event(iid, "false_report", "", by["g"], created + 3 * H, new_status="false_report")
            else:
                v_at = created + int((0.5 + rnd() * 3.5) * H)
                r_at = v_at + int((1 + rnd() * 5) * H)
                self.add_event(iid, "verified", "", by["g"], v_at, new_status="verified")
                self.add_event(iid, "responded", "", by["g"], r_at, new_status="responded")
                self.add_event(iid, "resolved", "", by["o"], r_at + int((24 + rnd() * 72) * H), new_status="resolved")
            made += 1
