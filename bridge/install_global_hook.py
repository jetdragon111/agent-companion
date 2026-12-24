#!/usr/bin/env python3
"""
bridge/install_global_hook.py — Optional helper to register or remove the Mecha-Shark
Antigravity lifecycle hook globally in `~/.gemini/config/hooks.json` so the widget
reacts to Antigravity sessions across ALL workspaces (not only this repository).

Usage:
  python -X utf8 bridge/install_global_hook.py             # Install / update global hook
  python -X utf8 bridge/install_global_hook.py --uninstall # Remove global hook
  python -X utf8 bridge/install_global_hook.py --dry-run   # Preview resulting hooks.json
"""

import argparse
import json
import os
import shutil

HOOK_KEY = "agent-companion-status"
LEGACY_HOOK_KEY = "mecha-shark-status"
BRIDGE_DIR = os.path.dirname(os.path.abspath(__file__))
HOOK_SCRIPT = os.path.join(BRIDGE_DIR, "agy_hook.py").replace("\\", "/")
GLOBAL_HOOKS_PATH = os.path.join(os.path.expanduser("~"), ".gemini", "config", "hooks.json")


def build_hook_entry() -> dict:
    cmd = f'python -X utf8 "{HOOK_SCRIPT}"'
    handler = {"type": "command", "command": cmd, "timeout": 5}
    return {
        "enabled": True,
        "SessionStart": [handler],
        "PreInvocation": [handler],
        "PostToolUse": [{"matcher": "*", "hooks": [handler]}],
        "PostInvocation": [handler],
        "Stop": [handler],
    }


def main():
    parser = argparse.ArgumentParser(description="Install/uninstall global Antigravity hook for Mecha-Shark")
    parser.add_argument("--uninstall", action="store_true", help="Remove the hook from global hooks.json")
    parser.add_argument("--dry-run", action="store_true", help="Print resulting JSON without writing")
    args = parser.parse_args()

    existing = {}
    if os.path.exists(GLOBAL_HOOKS_PATH):
        with open(GLOBAL_HOOKS_PATH, "r", encoding="utf-8") as f:
            content = f.read().strip()
            if content:
                parsed = json.loads(content)
                if not isinstance(parsed, dict):
                    raise SystemExit(f"[error] Expected JSON object in {GLOBAL_HOOKS_PATH}")
                existing = parsed

    if args.uninstall:
        removed_any = False
        for k in (HOOK_KEY, LEGACY_HOOK_KEY):
            if k in existing:
                del existing[k]
                removed_any = True
        if removed_any:
            action = "Removed"
        else:
            print(f"[info] '{HOOK_KEY}' was not present in {GLOBAL_HOOKS_PATH}.")
            return
    else:
        existing.pop(LEGACY_HOOK_KEY, None)
        existing[HOOK_KEY] = build_hook_entry()
        action = "Installed"

    rendered = json.dumps(existing, indent=2, ensure_ascii=False) + "\n"
    if args.dry_run:
        print(f"# Preview for {GLOBAL_HOOKS_PATH}:\n{rendered}")
        return

    os.makedirs(os.path.dirname(GLOBAL_HOOKS_PATH), exist_ok=True)
    if os.path.exists(GLOBAL_HOOKS_PATH):
        shutil.copy2(GLOBAL_HOOKS_PATH, GLOBAL_HOOKS_PATH + ".bak")
    with open(GLOBAL_HOOKS_PATH, "w", encoding="utf-8") as f:
        f.write(rendered)

    print(f"[ok] {action} '{HOOK_KEY}' in {GLOBAL_HOOKS_PATH}")


if __name__ == "__main__":
    main()
