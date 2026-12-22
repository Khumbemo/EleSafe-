"""The create-officer command used to make the first officer on a --no-demo server."""

import contextlib
import io
import tempfile
import unittest
from pathlib import Path

from hatialert.__main__ import create_officer, main
from hatialert.passwords import problem
from hatialert.api import App
from hatialert.security import verify_pin
from hatialert.store import Store


class CreateOfficerTests(unittest.TestCase):
    def test_new_officer_gets_temporary_password(self):
        store = Store(pin_iterations=1000)
        user, password = create_officer(store, "+91 98765 43210", "Asst. Conservator", "Wokha Town")
        self.assertEqual((user["phone"], user["role"], user["village"]), ("9876543210", "officer", "Wokha Town"))
        self.assertEqual(user["secret_kind"], "password")
        self.assertTrue(user["must_change_pin"])
        self.assertRegex(password, r"^[a-z2-9]{4}(-[a-z2-9]{4}){3}$")
        self.assertTrue(verify_pin(password, user["pin_hash"]))
        # The temporary password signs in, and the API then only allows choosing a new one.
        app = App(store, demo=False)
        status, _, body = app.handle("POST", "/api/auth/login", "", f'{{"phone": "9876543210", "password": "{password}"}}', {})
        self.assertEqual(status, 200)
        self.assertIn('"must_change_pin": true', body)
        self.assertEqual(store.audit_log()[0]["action"], "cli_create_officer")

    def test_existing_account_is_promoted_with_temporary_password(self):
        store = Store(pin_iterations=1000)
        u = store.create_user("Villager One", "9876500001", "Wozhuro", "4826")
        store.add_session("tok", u["id"], 1)
        user, password = create_officer(store, "9876500001", "", "")
        self.assertEqual(user["role"], "officer")
        self.assertFalse(verify_pin("4826", store.user(u["id"])["pin_hash"]))  # the PIN no longer opens officer access
        self.assertTrue(verify_pin(password, store.user(u["id"])["pin_hash"]))
        self.assertIsNone(store.user_by_token("tok"))

    def test_rerun_recovers_a_locked_out_officer(self):
        store = Store(pin_iterations=1000)
        _, first = create_officer(store, "9876543210", "Range Officer", "Wokha Town")
        store.add_failed_login("9876543210", "x", 1)
        user, second = create_officer(store, "9876543210", "", "")
        self.assertNotEqual(first, second)
        self.assertTrue(verify_pin(second, user["pin_hash"]))
        self.assertEqual(store.failed_logins(0, phone="9876543210"), [])

    def test_bad_input_is_refused(self):
        store = Store(pin_iterations=1000)
        with self.assertRaises(ValueError):
            create_officer(store, "12345", "Name", "Wokha Town")
        with self.assertRaises(ValueError):
            create_officer(store, "9876543210", "Name", "Atlantis")
        with self.assertRaises(ValueError):
            create_officer(store, "9876543210", "X", "Wokha Town")
        self.assertTrue(store.is_empty())

    def test_temp_password_passes_the_rules(self):
        from hatialert.passwords import temp_password
        for _ in range(300):
            self.assertIsNone(problem(temp_password(), "Range Officer", "9876543210"))

    def test_command_line(self):
        with tempfile.TemporaryDirectory() as d:
            db = str(Path(d) / "h.db")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                main(["create-officer", "--db", db, "--phone", "9876543210", "--name", "Range Officer", "--village", "Wokha Town"])
            self.assertIn("Temporary password:", out.getvalue())
            store = Store(db)
            self.assertEqual(store.user_by_phone("9876543210")["role"], "officer")
            store.db.close()


if __name__ == "__main__":
    unittest.main()
