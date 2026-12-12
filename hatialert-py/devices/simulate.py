#!/usr/bin/env python3
"""Pretend to be a village warning device (siren or light): poll HatiAlert
like the ESP32 firmware does and print ALARM or quiet.

    python devices/simulate.py --url https://hatialert.example.org --token hd_...
    HATIALERT_DEVICE_TOKEN=hd_... python devices/simulate.py --url http://127.0.0.1:8000 --polls 3

Standard library only. Use it to check a new device key and the server before
wiring real hardware, or to watch what a siren in a village would be doing.
Exit status: 0 done, 2 key refused (unknown or switched off), 3 server unreachable.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

FIRMWARE = "simulate.py/1"


def poll(url: str, token: str, timeout: float = 10.0) -> tuple[int, dict, int | None]:
    """One request: (HTTP status, JSON body, Retry-After seconds or None)."""
    req = urllib.request.Request(url.rstrip("/") + "/api/device/state",
                                 headers={"Authorization": f"Bearer {token}", "X-HatiAlert-Firmware": FIRMWARE,
                                          "User-Agent": FIRMWARE})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}"), None
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read() or b"{}")
        except ValueError:
            body = {}
        retry = e.headers.get("Retry-After")
        return e.code, body, int(retry) if retry and retry.isdigit() else None


def describe(state: dict) -> str:
    if state.get("alarm"):
        left = ""
        if state.get("until"):
            left = f" (for up to {max(0, (state['until'] - time.time() * 1000) / 3_600_000):.1f} h unless an all-clear comes)"
        return f"ALARM {state.get('village')}: alert {state.get('alert_id')}: {state.get('message', '')}{left}"
    return f"quiet {state.get('village')}"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--url", default="http://127.0.0.1:8000", help="HatiAlert address (default http://127.0.0.1:8000)")
    ap.add_argument("--token", default=os.environ.get("HATIALERT_DEVICE_TOKEN", ""), help="device key (or HATIALERT_DEVICE_TOKEN)")
    ap.add_argument("--polls", type=int, default=0, help="stop after this many answers (default: run until Ctrl+C)")
    ap.add_argument("--interval", type=float, default=None, help="seconds between polls (default: what the server says)")
    args = ap.parse_args(argv)
    if not args.token:
        ap.error("give the device key with --token or HATIALERT_DEVICE_TOKEN")
    done = 0
    while True:
        try:
            status, body, retry = poll(args.url, args.token)
        except (urllib.error.URLError, OSError) as e:
            print(f"offline: {e}", flush=True)
            return 3
        if status in (401, 403):
            print(f"refused ({status}): {body.get('error', '')}", flush=True)
            return 2
        if status == 429:
            wait = retry or 10
            print(f"too soon, waiting {wait} s", flush=True)
            time.sleep(wait)
            continue
        if status != 200:
            print(f"error {status}: {body.get('error', '')}", flush=True)
            return 3
        print(describe(body), flush=True)
        done += 1
        if args.polls and done >= args.polls:
            return 0
        time.sleep(args.interval if args.interval is not None else body.get("poll_seconds", 30))


if __name__ == "__main__":
    sys.exit(main())
