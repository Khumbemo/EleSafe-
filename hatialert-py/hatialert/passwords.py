"""Forest officers sign in with a password instead of a PIN.

Officers can change roles, reset other people's PINs, edit villages, add
siren keys and export every report, so their sign-in is the one most worth
guessing. A 4-6 digit PIN has at most a million values; these rules follow
NIST SP 800-63B-4 (2025), section 3.1.1.2, for a password that is the only
sign-in factor:

- at least 15 characters (MIN_LEN), counted after Unicode NFKC
  normalisation, and up to 128 (NIST: allow at least 64);
- every character allowed, spaces included, and no "must contain a symbol"
  rules (NIST: verifiers SHALL NOT impose composition rules);
- predictable values refused: few different characters, keyboard and
  counting runs, the person's own phone number, and passwords built mostly
  from the app's name, the person's name or words like "forest" (NIST:
  compare against commonly-used, expected or compromised values and
  context-specific words).

Villagers and guards keep their PINs; the same login limits (wrong tries per
number, per network and per day) apply to both.
"""

from __future__ import annotations

import re
import secrets
import unicodedata

MIN_LEN = 15
MAX_LEN = 128

# Words a guesser would try first for this app (lower case).
CONTEXT_WORDS = (
    "hatialert", "hati", "alert", "elephants", "elephant", "wokha", "nagaland", "nagamese",
    "forest", "officer", "password", "passw0rd", "admin", "welcome", "qwerty", "letmein",
)
# Runs along the keyboard or counting order, both directions.
_RUNS = ("abcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnm", "qazwsxedcrfvtgbyhnujmikolp",
         "1234567890" * 3, "0987654321" * 3, "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p")
_RUNS = _RUNS + tuple(r[::-1] for r in _RUNS)

# Temporary passwords: no 0/o, 1/l/i, so they can be read out over the phone.
_TEMP_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"


def normalize(text) -> str:
    """NFKC, so the same password typed on two keyboards matches."""
    return unicodedata.normalize("NFKC", str(text or ""))


def problem(password, name: str = "", phone: str = "") -> str | None:
    """Why `password` can't be used, or None when it can."""
    pw = normalize(password)
    if len(pw) < MIN_LEN:
        return f"Use at least {MIN_LEN} characters. Four or more unrelated words work well."
    if len(pw) > MAX_LEN:
        return f"Keep it under {MAX_LEN + 1} characters."
    if not pw.strip():
        return f"Use at least {MIN_LEN} characters. Four or more unrelated words work well."
    low = pw.casefold()
    squashed = re.sub(r"\s+", "", low)
    if len(set(squashed)) < 5:
        return "That password is too easy to guess. Avoid repeating the same few characters."
    if any(squashed in run for run in _RUNS):
        return "That password is too easy to guess. Avoid keyboard and number runs."
    digits = re.sub(r"\D", "", phone or "")
    if len(digits) >= 10 and digits[-10:] in re.sub(r"\D", "", low):
        return "Don't put your phone number in your password."
    # What is left after taking out the words a guesser would try first.
    words = list(CONTEXT_WORDS) + [w for w in re.findall(r"[^\W\d_]{3,}", (name or "").casefold())]
    rest = low
    if len(digits) >= 10:
        rest = rest.replace(digits[-10:], " ")
    for w in sorted(set(words), key=len, reverse=True):
        rest = rest.replace(w, " ")
    if len(re.sub(r"[\W_]", "", rest)) < 8:
        return "Don't build it from the app's name, your name or words like 'forest' and 'elephant'."
    return None


def temp_password() -> str:
    """16 random characters in four groups (about 79 bits), e.g. 'k7mp-x3qa-9fhr-t2wd'."""
    return "-".join("".join(secrets.choice(_TEMP_ALPHABET) for _ in range(4)) for _ in range(4))
