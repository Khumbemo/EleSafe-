"""Village warning devices (sirens, lights) and reports sent by text message."""

import hashlib
import json
import subprocess
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode

from hatialert import domain, inbound
from hatialert.api import App
from hatialert.inbound import InboundConfig
from hatialert.server import make_handler
from hatialert.store import Store
from tests.test_hatialert import T0, Client, Clock, FakeSms, as_role, make_app

ROOT = Path(__file__).resolve().parents[1]
VILLAGES = [v["name"] for v in domain.VILLAGES]
SECRET = "s3cret-webhook-value"


def device_get(app, token, ip="10.0.0.9", fw=None):
    headers = {"Authorization": f"Bearer {token}", "X-HatiAlert-Client": ip}
    if fw:
        headers["X-HatiAlert-Firmware"] = fw
    status, ctype, text, extra = app.handle_full("GET", "/api/device/state", "", b"", headers)
    return status, json.loads(text), extra


class DeviceTests(unittest.TestCase):
    def setUp(self):
        self.app, self.clock = make_app()
        self.off = as_role(self.app, "officer")
        self.guard = as_role(self.app, "guard")

    def add(self, name="Siren at the church", village="Sanis"):
        s, d = self.off.call("POST", "/api/devices", {"name": name, "village": village})
        self.assertEqual(s, 200, d)
        return d

    def tick(self, ms=11_000):
        self.clock.t += ms

    def test_create_shows_key_once_and_stores_only_a_hash(self):
        d = self.add()
        token = d["token"]
        self.assertTrue(token.startswith("hd_") and len(token) > 40)
        row = self.app.store.device(d["device"]["id"])
        self.assertEqual(row["token_hash"], hashlib.sha256(token.encode()).hexdigest())
        dump = "\n".join(self.app.store.db.iterdump())
        self.assertNotIn(token, dump)  # the key itself is nowhere in the database
        listed = self.off.call("GET", "/api/devices")[1]
        self.assertEqual(listed["poll_seconds"], 30)
        self.assertEqual([x["name"] for x in listed["devices"]], ["Siren at the church"])
        self.assertNotIn("token", json.dumps(listed))
        self.assertIsNone(listed["devices"][0]["last_seen_at"])
        self.assertEqual(self.app.store.audit_log()[0]["action"], "device_add")
        self.assertNotIn(token, json.dumps(self.app.store.audit_log()))

    def test_officers_only_and_validation(self):
        for c in (self.guard, as_role(self.app, "villager")):
            self.assertEqual(c.call("GET", "/api/devices")[0], 403)
            self.assertEqual(c.call("POST", "/api/devices", {"name": "x", "village": "Sanis"})[0], 403)
        self.assertEqual(self.off.call("POST", "/api/devices", {"name": "", "village": "Sanis"})[1]["field"], "name")
        self.assertEqual(self.off.call("POST", "/api/devices", {"name": "x", "village": "Atlantis"})[1]["field"], "village")
        self.assertEqual(self.off.call("PATCH", "/api/devices/99", {"name": "x"})[0], 404)

    def test_device_key_and_user_session_never_swap(self):
        token = self.add()["token"]
        dev = Client(self.app)
        dev.token = token
        self.assertEqual(dev.call("GET", "/api/me")[0], 401)  # a device key is not a sign-in
        self.assertEqual(dev.call("GET", "/api/overview")[0], 401)
        s, body, _ = device_get(self.app, self.off.token)  # a sign-in is not a device key
        self.assertEqual((s, body["error"]), (401, "Unknown device key."))
        self.assertEqual(device_get(self.app, "hd_" + "x" * 43)[0], 401)
        self.assertEqual(device_get(self.app, "")[0], 401)

    def test_alarm_follows_warning_all_clear_and_expiry(self):
        token = self.add(village="Sanis")["token"]
        s, st, _ = device_get(self.app, token, fw="esp32-siren/1.0")
        self.assertEqual(s, 200)
        self.assertEqual(st, {"village": "Sanis", "alarm": False, "level": None, "alert_id": None, "message": "",
                              "sent_at": None, "until": None, "poll_seconds": 30})
        self.tick()
        s, a = self.guard.call("POST", "/api/alerts", {"level": "warning", "message": "Herd of 8 near Sanis school. Stay indoors.", "villages": ["Sanis"]})
        self.assertEqual(s, 200)
        st = device_get(self.app, token)[1]
        self.assertEqual((st["alarm"], st["level"], st["alert_id"]), (True, "warning", a["id"]))
        self.assertEqual(st["until"], a["sent_at"] + domain.DAY_MS)
        self.assertTrue(st["message"].startswith("Herd of 8"))
        # Information alerts don't change it; an all-clear for the village stops it.
        self.tick()
        self.guard.call("POST", "/api/alerts", {"level": "info", "message": "Patrol tonight", "villages": ["Sanis"]})
        self.assertTrue(device_get(self.app, token)[1]["alarm"])
        self.tick()
        self.guard.call("POST", "/api/alerts", {"level": "all_clear", "message": "Herd gone", "villages": ["Sanis", "Ralan"]})
        self.assertFalse(device_get(self.app, token)[1]["alarm"])
        # A new warning sounds again, then stops by itself after 24 hours.
        self.tick()
        self.guard.call("POST", "/api/alerts", {"level": "warning", "message": "Back again", "villages": ["Sanis"]})
        self.assertTrue(device_get(self.app, token)[1]["alarm"])
        sent = self.clock.t
        self.clock.t = sent + domain.DAY_MS - 1
        self.assertTrue(device_get(self.app, token)[1]["alarm"])
        self.clock.t = sent + domain.DAY_MS + 11_000
        self.assertFalse(device_get(self.app, token)[1]["alarm"])

    def test_other_villages_do_not_sound(self):
        token = self.add(village="Longsa")["token"]
        self.guard.call("POST", "/api/alerts", {"level": "warning", "message": "x", "villages": ["Sanis"]})
        self.assertFalse(device_get(self.app, token)[1]["alarm"])
        # The demo data's sample warning covers Wozhuro: a device there sounds.
        w = self.add(name="Wozhuro beacon", village="Wozhuro")["token"]
        self.assertTrue(device_get(self.app, w)[1]["alarm"])

    def test_poll_rate_limit_and_last_seen(self):
        d = self.add()
        token = d["token"]
        self.assertEqual(device_get(self.app, token, ip="10.1.2.3", fw="esp32-siren/1.0")[0], 200)
        self.clock.t += 4000
        s, body, extra = device_get(self.app, token)
        self.assertEqual((s, extra), (429, {"Retry-After": "6"}))
        self.clock.t += 6000
        self.assertEqual(device_get(self.app, token)[0], 200)
        row = self.off.call("GET", "/api/devices")[1]["devices"][0]
        self.assertEqual((row["last_seen_at"], row["last_ip"], row["firmware"]), (self.clock.t, "10.0.0.9", "esp32-siren/1.0"))

    def test_switch_off_rename_move_new_key_delete(self):
        d = self.add()
        did, old = d["device"]["id"], d["token"]
        s, v = self.off.call("PATCH", f"/api/devices/{did}", {"active": False})
        self.assertFalse(v["active"])
        s, body, _ = device_get(self.app, old)
        self.assertEqual((s, body["error"]), (403, "This device is switched off."))
        self.off.call("PATCH", f"/api/devices/{did}", {"active": True, "name": "School siren", "village": "Wozhuro"})
        st = device_get(self.app, old)[1]
        self.assertEqual((st["village"], st["alarm"]), ("Wozhuro", True))
        self.tick()
        s, r = self.off.call("POST", f"/api/devices/{did}/rotate")
        self.assertEqual(s, 200)
        self.assertNotEqual(r["token"], old)
        self.assertEqual(device_get(self.app, old)[0], 401)
        self.assertEqual(device_get(self.app, r["token"])[0], 200)
        self.assertEqual(self.off.call("DELETE", f"/api/devices/{did}")[1], {"ok": True})
        self.tick()
        self.assertEqual(device_get(self.app, r["token"])[0], 401)
        actions = [a["action"] for a in self.app.store.audit_log()]
        self.assertEqual(actions[:5], ["device_delete", "device_new_key", "device_update", "device_update", "device_add"])

    def test_answer_is_small(self):
        token = self.add(village="Wozhuro")["token"]
        status, ctype, text = self.app.handle("GET", "/api/device/state", "", b"", {"Authorization": f"Bearer {token}"})
        self.assertEqual(status, 200)
        self.assertLess(len(text), 300)
        self.assertNotIn(": ", text)


class LiveServer:
    """A real HTTP server on a free port around an App with a test clock."""

    def __init__(self, app):
        class Quiet(make_handler(app)):
            def log_message(self, fmt, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class SimulatorTests(unittest.TestCase):
    """devices/simulate.py against a running server, as a real device would poll."""

    def setUp(self):
        self.app, self.clock = make_app()
        self.server = LiveServer(self.app)
        self.addCleanup(self.server.close)
        self.off, self.guard = as_role(self.app, "officer"), as_role(self.app, "guard")

    def simulate(self, token, *extra):
        r = subprocess.run([sys.executable, str(ROOT / "devices" / "simulate.py"), "--url", self.server.url, "--token", token, *extra],
                           capture_output=True, text=True, timeout=30)
        return r.returncode, r.stdout.strip()

    def test_simulated_device(self):
        d = self.off.call("POST", "/api/devices", {"name": "Test siren", "village": "Ralan"})[1]
        code, out = self.simulate(d["token"], "--polls", "1")
        self.assertEqual((code, out), (0, "quiet Ralan"))
        self.clock.t += 15_000
        a = self.guard.call("POST", "/api/alerts", {"level": "warning", "message": "Herd crossing the Ralan road", "villages": ["Ralan"]})[1]
        code, out = self.simulate(d["token"], "--polls", "1")
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith(f"ALARM Ralan: alert {a['id']}: Herd crossing the Ralan road"), out)
        self.clock.t += 15_000
        self.guard.call("POST", "/api/alerts", {"level": "all_clear", "message": "Gone", "villages": ["Ralan"]})
        self.assertEqual(self.simulate(d["token"], "--polls", "1"), (0, "quiet Ralan"))
        row = self.off.call("GET", "/api/devices")[1]["devices"][0]
        self.assertEqual((row["firmware"], row["last_ip"]), ("simulate.py/1", "127.0.0.1"))
        code, out = self.simulate("hd_not-a-real-key", "--polls", "1")
        self.assertEqual((code, out), (2, "refused (401): Unknown device key."))

    def test_retry_after_reaches_the_device(self):
        import urllib.error
        import urllib.request
        token = self.off.call("POST", "/api/devices", {"name": "x", "village": "Ralan"})[1]["token"]
        req = lambda: urllib.request.urlopen(urllib.request.Request(self.server.url + "/api/device/state",  # noqa: E731
                                                                    headers={"Authorization": f"Bearer {token}"}), timeout=10)
        with req() as r:
            self.assertEqual(r.status, 200)
        with self.assertRaises(urllib.error.HTTPError) as e:
            req()
        self.assertEqual((e.exception.code, e.exception.headers["Retry-After"]), (429, "10"))


# -- reports by SMS -----------------------------------------------------------
PARSE_CASES = [
    # text, (village, type, herd) or failure reason
    ("HATI WOZHURO 5 CROP", ("Wozhuro", "crop_raid", 5)),
    ("hati sanis 2", ("Sanis", "sighting", 2)),
    ("HATI Baghty sighted", ("Baghty", "sighting", None)),
    ("  hati    ralan   3   house  ", ("Ralan", "property_damage", 3)),
    ("Hati Wozuro 4 kheti", ("Wozhuro", "crop_raid", 4)),           # typo in the village
    ("HATI wokha town 1 dead", ("Wokha Town", "death", 1)),          # two-word village
    ("hati wokha 2 injured", ("Wokha Town", "injury", 2)),           # unique start of a name
    ("HATI Tening pal jaache 12", ("Tening", "herd_movement", 12)),  # Nagamese "Pal jaache"
    ("hati englan ghor tuta", ("Englan", "property_damage", None)),  # Nagamese "Ghar tuta" (one typo)
    ("hati longsa manuh ahata", ("Longsa", "injury", None)),         # Nagamese "Manuh ahata"
    ("HATI Bhandari mara", ("Bhandari", "death", None)),             # Nagamese "Manuh mara"
    ("hati wosanda herd moving 9", ("Wosanda", "herd_movement", 9)),
    ("HATHI, Sanis: 3 elephants in the paddy!", ("Sanis", "crop_raid", 3)),
    ("hati 6 crop baghty", ("Baghty", "crop_raid", 6)),              # village last
    ("hati baghti injurd", ("Baghty", "injury", None)),              # typos in both
    ("HATI Ralan crop killed", ("Ralan", "death", None)),            # the more serious type wins
    ("hati sanis 999", ("Sanis", "sighting", None)),                 # not a herd size
    ("HATI Atlantis 5 crop", "village"),
    ("hati wo 2", "village"),                                        # Wozhuro, Wokha Town or Wosanda?
    ("hati 5 crop", "village"),
    ("hello there", "keyword"),
    ("", "keyword"),
]


class ParseTests(unittest.TestCase):
    def test_parse_table(self):
        self.assertGreaterEqual(len(PARSE_CASES), 15)
        for text, want in PARSE_CASES:
            got = inbound.parse(text, VILLAGES)
            if isinstance(want, str):
                self.assertEqual(got, {"ok": False, "reason": want}, text)
            else:
                self.assertEqual((got["ok"], got["village"], got["type"], got["herd_size"]), (True, *want), text)

    def test_replies_fit_one_sms(self):
        gsm7 = set("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà")
        for text in (inbound.received_text("HA-2612-0042", "Wokha Town"), inbound.help_text(["Wokha Town", "Wozhuro"]),
                     inbound.help_text(["Chudi Mekhuli Ralan", "Another long village name", "Lotsu"])):
            self.assertLessEqual(len(text), 160, text)
            self.assertTrue(set(text) <= gsm7, text)
        self.assertEqual(inbound.received_text("HA-2612-0042", "Wozhuro"),
                         "HatiAlert: report HA-2612-0042 received for Wozhuro. Forest staff will check. Danger? Call 112.")


def sms_inbound_app(secret=SECRET, sms=None, env=None):
    clock = Clock()
    store = Store(pin_iterations=1000)
    store.seed(at=T0)
    cfg = InboundConfig({"HATIALERT_SMS_INBOUND_SECRET": secret, **(env or {})})
    return App(store, clock=clock, sms=sms, inbound_sms=cfg), clock


def post_sms(app, sender, text, secret=SECRET, how="header", form=True, fields=("from", "text")):
    headers, query = {"X-HatiAlert-Client": "203.0.113.5"}, ""
    if how == "header" and secret is not None:
        headers["X-HatiAlert-Secret"] = secret
    if how == "query" and secret is not None:
        query = urlencode({"secret": secret})
    data = {fields[0]: sender, fields[1]: text}
    if form:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        body = urlencode(data).encode()
    else:
        headers["Content-Type"] = "application/json"
        body = json.dumps(data).encode()
    status, ctype, out = app.handle("POST", "/api/sms/inbound", query, body, headers)
    return status, json.loads(out)


def replies(app, phone=None):
    rows = app.store.all("SELECT * FROM outbox WHERE kind = 'reply' ORDER BY id")
    return [r for r in rows if phone is None or r["phone"] == phone]


class InboundSmsTests(unittest.TestCase):
    def test_disabled_without_secret(self):
        app, _ = make_app()
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 2")[0], 404)
        app2, _ = sms_inbound_app(secret="")
        self.assertEqual(post_sms(app2, "9811111111", "HATI Sanis 2")[0], 404)

    def test_secret_checks(self):
        app, _ = sms_inbound_app()
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 2", secret=None), (403, {"error": "Wrong or missing secret.", "field": None}))
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 2", secret="wrong")[0], 403)
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 2", secret=SECRET[:-1])[0], 403)
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 2", how="query", secret="nope")[0], 403)
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 2")[1]["result"], "report")
        self.assertEqual(post_sms(app, "9822222222", "HATI Sanis 3", how="query", form=False)[1]["result"], "report")
        self.assertEqual(replies(app, "9811111111")[0]["status"], "manual")  # no SMS provider: texted by hand
        # Bad requests from a misconfigured provider
        self.assertEqual(post_sms(app, "", "HATI Sanis 2")[1]["field"], "from")
        self.assertEqual(post_sms(app, "12345", "HATI Sanis 2")[0], 400)

    def test_configurable_field_names(self):
        app, _ = sms_inbound_app(env={"HATIALERT_SMS_INBOUND_FROM": "sender", "HATIALERT_SMS_INBOUND_TEXT": "message"})
        s, r = post_sms(app, "+91 98111 11111", "hati ralan 2 crop", fields=("sender", "message"), form=False)
        self.assertEqual((s, r["result"]), (200, "report"))

    def test_unknown_sender_report(self):
        app, clock = sms_inbound_app(sms=FakeSms())
        s, r = post_sms(app, "+919811111111", "HATI WOZHURO 5 CROP")
        self.assertEqual((s, r["result"], r["registered"]), (200, "report", False))
        inc = app.store.incident(r["incident_id"])
        v = app.store.village("Wozhuro")
        self.assertEqual((inc["type"], inc["severity"], inc["herd_size"], inc["village"]), ("crop_raid", "high", 5, "Wozhuro"))
        self.assertEqual((inc["lat"], inc["lng"], inc["source"], inc["sms_from"], inc["reporter_id"]), (v["lat"], v["lng"], "sms", "9811111111", None))
        self.assertEqual(inc["description"], "Reported by SMS: HATI WOZHURO 5 CROP")
        rep = replies(app)
        self.assertEqual(len(rep), 1)
        self.assertEqual((rep[0]["phone"], rep[0]["status"]), ("9811111111", "queued"))
        self.assertEqual(rep[0]["body"], f"HatiAlert: report {r['ref']} received for Wozhuro. Forest staff will check. Danger? Call 112.")
        self.assertTrue(r["ref"].startswith("HA-") and r["ref"].endswith(f"-{r['incident_id']:04d}"))
        # It is a normal case: staff see it with the sender's number, verify it as usual.
        guard = as_role(app, "guard")
        seen = guard.call("GET", f"/api/incidents/{r['incident_id']}")[1]
        self.assertEqual((seen["source"], seen["sms_from"], seen["reporter"], seen["status"]), ("sms", "9811111111", None, "reported"))
        self.assertEqual(guard.call("PATCH", f"/api/incidents/{r['incident_id']}", {"status": "verified"})[1]["status"], "verified")
        listed = [i for i in guard.call("GET", "/api/incidents")[1] if i["id"] == r["incident_id"]][0]
        self.assertEqual((listed["source"], listed["sms_from"]), ("sms", "9811111111"))

    def test_number_hidden_from_villagers(self):
        app, _ = sms_inbound_app()
        iid = post_sms(app, "9811111111", "hati wozhuro 2")[1]["incident_id"]
        vil = as_role(app, "villager")
        seen = vil.call("GET", f"/api/incidents/{iid}")[1]
        self.assertEqual(seen["source"], "sms")
        self.assertNotIn("sms_from", seen)
        self.assertNotIn("9811111111", json.dumps(vil.call("GET", "/api/overview")[1]))
        self.assertNotIn("9811111111", json.dumps(vil.call("GET", "/api/incidents")[1]))
        self.assertNotIn("9811111111", seen["description"])

    def test_registered_sender_is_the_reporter(self):
        app, _ = sms_inbound_app()
        s, r = post_sms(app, "919000000001", "hati sanis 2 herd")  # the demo villager's number
        self.assertTrue(r["registered"])
        inc = app.store.incident(r["incident_id"])
        uid = app.store.user_by_phone("9000000001")["id"]
        self.assertEqual((inc["reporter_id"], inc["sms_from"]), (uid, "9000000001"))
        vil = as_role(app, "villager")
        mine = vil.call("GET", "/api/incidents?mine=1&status=all")[1]
        self.assertIn(r["incident_id"], [i["id"] for i in mine])
        self.assertEqual(replies(app)[0]["user_id"], uid)

    def test_unreadable_text_gets_help(self):
        app, _ = sms_inbound_app()
        s, r = post_sms(app, "9000000001", "Where do I report?")
        self.assertEqual((s, r["result"], r["reason"]), (200, "help", "keyword"))
        s, r = post_sms(app, "9000000001", "HATI Atlantis 5")
        self.assertEqual((r["result"], r["reason"]), ("help", "village"))
        body = replies(app)[0]["body"]
        # Their own village first as the example.
        self.assertEqual(body, "HatiAlert: send HATI, village, number, what. E.g. HATI Wozhuro 5 crop or HATI Wokha Town 2 herd. Danger? Call 112.")
        n = app.store.one("SELECT COUNT(*) AS n FROM incidents WHERE source = 'sms'")["n"]
        self.assertEqual(n, 0)
        # At most 3 help texts an hour to one number.
        post_sms(app, "9000000001", "?")
        self.assertEqual(post_sms(app, "9000000001", "??")[1]["result"], "limited")
        self.assertEqual(len(replies(app)), 3)

    def test_resend_is_not_a_duplicate_report(self):
        app, clock = sms_inbound_app()
        a = post_sms(app, "9811111111", "HATI Sanis 2")[1]
        clock.t += 60_000
        b = post_sms(app, "9811111111", "  hati   SANIS 2 ")[1]  # same words, different case and spaces
        self.assertEqual((b["result"], b["ref"]), ("duplicate", a["ref"]))
        self.assertEqual(len(replies(app)), 1)
        c = post_sms(app, "9822222222", "HATI Sanis 2")[1]  # someone else
        self.assertEqual(c["result"], "report")
        clock.t += 10 * 60_000
        d = post_sms(app, "9811111111", "HATI Sanis 2")[1]  # later: a new sighting
        self.assertEqual(d["result"], "report")
        self.assertNotEqual(d["ref"], a["ref"])

    def test_rate_limit_per_sender(self):
        app, clock = sms_inbound_app()
        for k in range(20):
            self.assertEqual(post_sms(app, "9811111111", f"HATI Sanis {k + 1}")[1]["result"], "report")
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 50")[1]["result"], "limited")
        self.assertEqual(len(replies(app, "9811111111")), 20)  # no reply to a flood
        self.assertEqual(post_sms(app, "9822222222", "HATI Sanis 50")[1]["result"], "report")
        clock.t += domain.HOUR_MS + 1
        self.assertEqual(post_sms(app, "9811111111", "HATI Sanis 51")[1]["result"], "report")
        # A registered villager shares the limit with their reports from the app.
        vil = as_role(app, "villager")
        for _ in range(20):
            vil.call("POST", "/api/incidents", {"type": "sighting", "village": "Sanis"})
        self.assertEqual(post_sms(app, "9000000001", "HATI Sanis 2")[1]["result"], "limited")

    def test_staff_see_replies_and_inbound_status(self):
        app, _ = sms_inbound_app()
        r = post_sms(app, "9811111111", "HATI Sanis 2")[1]
        off = as_role(app, "officer")
        box = off.call("GET", "/api/outbox")[1]
        self.assertEqual(len(box["replies"]), 1)
        rep = box["replies"][0]
        self.assertEqual((rep["phone"], rep["status"], rep["name"]), ("9811111111", "manual", None))
        self.assertIn(r["ref"], rep["text"])
        self.assertEqual(off.call("POST", "/api/outbox/mark", {"ids": [rep["id"]], "status": "sent"})[1]["updated"], 1)
        st = off.call("GET", "/api/admin/status")[1]
        self.assertEqual(st["sms_inbound"], {"enabled": True, "path": "/api/sms/inbound", "header": "X-HatiAlert-Secret",
                                             "from_field": "from", "text_field": "text", "received_24h": 1, "last_at": T0})
        self.assertNotIn(SECRET, json.dumps(st))
        self.assertFalse(as_role(make_app()[0], "officer").call("GET", "/api/admin/status")[1]["sms_inbound"]["enabled"])


class MigrationTests(unittest.TestCase):
    def test_old_incidents_get_source_app(self):
        import sqlite3
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            path = f"{d}/old.db"
            old = sqlite3.connect(path)
            old.executescript("""CREATE TABLE incidents (id INTEGER PRIMARY KEY, type TEXT NOT NULL, severity TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'reported', herd_size INTEGER NOT NULL DEFAULT 0, casualties INTEGER NOT NULL DEFAULT 0,
                crop_acres REAL NOT NULL DEFAULT 0, property_inr INTEGER NOT NULL DEFAULT 0, heading TEXT NOT NULL DEFAULT '',
                village TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, place TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '', reporter_id INTEGER, sample INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
                INSERT INTO incidents (type, severity, village, lat, lng, created_at, updated_at) VALUES ('sighting', 'low', 'Sanis', 26.1, 94.3, 1, 1);""")
            old.commit(); old.close()
            st = Store(path)
            row = st.incident(1)
            self.assertEqual((row["source"], row["sms_from"]), ("app", None))
            self.assertEqual(st.devices(), [])


if __name__ == "__main__":
    unittest.main()


class SenderNumberFormatTest(unittest.TestCase):
    """SMS gateways send the sender's number in several formats; all mean the same phone."""

    def test_formats_gateways_send(self):
        from hatialert.api import ApiError, normalize_phone
        for raw in ("9876543210", "+919876543210", "919876543210", "+91 98765 43210",
                    "09876543210", "0091 9876543210", "+91-98765-43210"):
            self.assertEqual(normalize_phone(raw), "9876543210", raw)
        for bad in ("98765", "00919876543", "+1 415 555 0100", "5876543210"):
            with self.assertRaises(ApiError, msg=bad):
                normalize_phone(bad)
