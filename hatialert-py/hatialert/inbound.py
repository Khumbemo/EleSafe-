"""Reports sent as text messages (SMS), for people without a smartphone or data.

The SMS provider forwards each text sent to the HatiAlert number to
POST /api/sms/inbound (see api.py). Settings come from environment variables:

  HATIALERT_SMS_INBOUND_SECRET  shared secret; inbound SMS is off (404) without it
  HATIALERT_SMS_INBOUND_FROM    form/JSON field with the sender's number (default: from)
  HATIALERT_SMS_INBOUND_TEXT    form/JSON field with the message text (default: text)

The provider sends the secret in the X-HatiAlert-Secret header or, if it can't
set headers, as ?secret=... on the webhook URL.

Message format (any letter case, extra spaces and small typos are fine):

    HATI <village> [number of elephants] [what happened]
    HATI WOZHURO 5 CROP      hati sanis 2      HATI Baghty sighted

This module only reads text; api.py turns the result into a normal report.
"""

from __future__ import annotations

import os
import re

PATH = "/api/sms/inbound"
SECRET_HEADER = "X-HatiAlert-Secret"

# The word that starts a report, and spellings people use for it.
KEYWORDS = ("hati", "hathi", "haathi", "hatti", "elephant", "elephants")

# What happened, by incident type (domain.INCIDENT_TYPES), most serious first:
# if a text has words for two types, the more serious one wins. English words,
# and the Nagamese words the app shows for each type ("Manuh mara", "Ghar tuta"...).
TYPE_WORDS = [
    ("death", ("dead", "death", "died", "killed", "kill", "mara", "mora", "morise")),
    ("injury", ("injured", "injury", "injure", "hurt", "wounded", "ahata", "ahat", "aghat")),
    ("property_damage", ("house", "home", "hut", "huts", "property", "damage", "damaged", "broken", "ghar", "tuta")),
    ("crop_raid", ("crop", "crops", "field", "fields", "paddy", "rice", "raid", "kheti", "barbad")),
    ("herd_movement", ("herd", "moving", "move", "moved", "pal", "jaache", "jai")),
    ("sighting", ("sighted", "sighting", "seen", "saw", "see", "dekha", "dikha", "dikhise")),
]
DEFAULT_TYPE = "sighting"
MAX_COUNT = 200  # domain.LIMITS["herd_size"]


class InboundConfig:
    def __init__(self, env=None):
        env = os.environ if env is None else env
        self.secret = env.get("HATIALERT_SMS_INBOUND_SECRET", "").strip()
        self.from_field = env.get("HATIALERT_SMS_INBOUND_FROM", "").strip() or "from"
        self.text_field = env.get("HATIALERT_SMS_INBOUND_TEXT", "").strip() or "text"

    @property
    def enabled(self) -> bool:
        return bool(self.secret)


class NoInbound:
    enabled, secret, from_field, text_field = False, "", "from", "text"


def normalize_text(text: str) -> str:
    """Lower case, one space between words: two texts that read the same match."""
    return " ".join(str(text or "").casefold().split())


def edit_distance(a: str, b: str, cap: int = 3) -> int:
    """Levenshtein distance, giving up (returning cap) once it is at least cap."""
    if abs(len(a) - len(b)) >= cap:
        return cap
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        if min(cur) >= cap:
            return cap
        prev = cur
    return min(prev[-1], cap)


def _key(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.casefold())


def match_village(words: str, villages: list[str]) -> str | None:
    """The one village `words` names: exact, a unique prefix (3+ letters), or a
    unique closest name within 1 typo (2 for names of 6+ letters)."""
    k = _key(words)
    if len(k) < 3 or k.isdigit():
        return None
    keys = {v: _key(v) for v in villages}
    exact = [v for v, vk in keys.items() if vk == k]
    if exact:
        return exact[0]
    pre = [v for v, vk in keys.items() if vk.startswith(k)]
    if len(pre) == 1:
        return pre[0]
    if pre:
        return None  # "wo" could be Wozhuro, Wokha Town or Wosanda
    best, found = 3, []
    for v, vk in keys.items():
        d = edit_distance(k, vk)
        if d <= (2 if len(vk) >= 6 else 1):
            if d < best:
                best, found = d, [v]
            elif d == best:
                found.append(v)
    return found[0] if len(found) == 1 else None


def _type_of(word: str) -> str | None:
    for kind, words in TYPE_WORDS:
        if word in words:
            return kind
    if len(word) >= 5:  # "injurd", "kileed": one typo in a longer word
        for kind, words in TYPE_WORDS:
            if any(len(w) >= 5 and edit_distance(word, w, 2) <= 1 for w in words):
                return kind
    return None


def parse(text: str, villages: list[str]) -> dict:
    """Read a report text. Returns {"ok": True, "village", "type", "herd_size"
    (None when not given)} or {"ok": False, "reason": "keyword" | "village"}."""
    words = re.findall(r"[^\W_]+", str(text or "").casefold())
    if not words or not (words[0] in KEYWORDS or (len(words[0]) >= 4 and edit_distance(words[0], "hati", 2) <= 1)):
        return {"ok": False, "reason": "keyword"}
    rest = words[1:]
    count = None
    kinds = []
    place = []
    for w in rest:
        if w.isdigit():
            if count is None and 0 < int(w) <= MAX_COUNT:
                count = int(w)
            continue
        kind = _type_of(w)
        if kind:
            kinds.append(kind)
        else:
            place.append(w)
    village = None
    # The village is usually right after HATI; try the longest run of words first
    # ("wokha town"), then shorter ones, from each position.
    for start in range(len(place)):
        for n in (3, 2, 1):
            if start + n <= len(place):
                village = match_village(" ".join(place[start:start + n]), villages)
                if village:
                    break
        if village:
            break
    if not village:
        # A village whose name is also a type word, e.g. a place called "Pal".
        for w in rest:
            if not w.isdigit() and _key(w) in {_key(v) for v in villages}:
                village = match_village(w, villages)
                break
    if not village:
        return {"ok": False, "reason": "village"}
    order = [k for k, _ in TYPE_WORDS]
    kind = min(kinds, key=order.index) if kinds else DEFAULT_TYPE
    return {"ok": True, "village": village, "type": kind, "herd_size": count}


def received_text(ref: str, village: str) -> str:
    """Reply to a report (register this wording as an SMS template, see deploy/README.md)."""
    return f"HatiAlert: report {ref} received for {village}. Forest staff will check. Danger? Call 112."


def help_text(examples: list[str]) -> str:
    """Reply to a text that couldn't be read: the format and two example villages
    (register this wording as an SMS template, see deploy/README.md)."""
    names = list(dict.fromkeys(examples)) or ["Wozhuro"]
    if len(names) == 1:
        names.append(names[0])

    def say(a, b):
        return f"HatiAlert: send HATI, village, number, what. E.g. HATI {a} 5 crop or HATI {b} 2 herd. Danger? Call 112."

    text = say(names[0], names[1])
    if len(text) > 160:  # long village names: the two shortest keep it to one SMS
        a, b = (sorted(names, key=len) + names)[:2]
        text = say(a, b)
    return text
