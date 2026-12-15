#!/usr/bin/env python3
"""
bridge/set_state.py — CLI tool to push states or run a live state demo against bridge/server.py.

Examples:
  python -X utf8 bridge/set_state.py thinking --detail "Planning refactor"
  python -X utf8 bridge/set_state.py done --ttl 4 --next idle
  python -X utf8 bridge/set_state.py demo
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.request

VALID_STATES = ("idle", "drowsy", "sleeping", "thinking", "working", "waiting", "responding", "done", "error")


def push(url: str, payload: dict) -> dict:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=2.0) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Push state updates to Mecha-Shark Bridge")
    parser.add_argument("state", choices=[*VALID_STATES, "demo"], help="Target state or 'demo'")
    parser.add_argument("--url", default="http://127.0.0.1:8765/api/state", help="Bridge state URL")
    parser.add_argument("--detail", default="", help="Optional status detail label")
    parser.add_argument("--camera", choices=["full", "upper", "face"], default=None, help="Optional camera preset")
    parser.add_argument("--ttl", type=float, default=None, help="Auto-decay seconds")
    parser.add_argument("--next", dest="next_state", choices=VALID_STATES, default="idle", help="State after TTL")
    args = parser.parse_args()

    try:
        if args.state == "demo":
            demo_steps = [
                ("thinking", "analyzing prompt", 2.5),
                ("working", "editing files", 2.5),
                ("waiting", "awaiting approval", 2.5),
                ("responding", "explaining changes", 3.0),
                ("done", "all tests passed", 2.5),
                ("error", "simulated fault", 2.5),
                ("drowsy", "5m idle droop", 2.5),
                ("sleeping", "10m nodding off", 2.5),
                ("idle", "", 0.0),
            ]
            for st, detail, wait_s in demo_steps:
                res = push(args.url, {"state": st, "source": "cli-demo", "detail": detail})
                print(f"-> {res['state']:10s} ({detail})")
                if wait_s > 0:
                    time.sleep(wait_s)
            return

        payload = {
            "state": args.state,
            "source": "cli",
            "detail": args.detail,
        }
        if args.camera:
            payload["camera"] = args.camera
        if args.ttl is not None:
            payload["ttl"] = args.ttl
            payload["nextState"] = args.next_state

        res = push(args.url, payload)
        print(json.dumps(res, ensure_ascii=False))
    except urllib.error.URLError as exc:
        print(f"[error] Could not reach bridge at {args.url}: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
