#!/usr/bin/env python3
"""Generate long random API keys for the Web UI and JSON API.

Keys are printed once and stored in `.wa-bot-keys.json` in this directory
(mode 0600). The bot only reads that file; keys are never stored in
`wa-bot.config.json` and the keys file is gitignored.
"""

import json
import os
import secrets
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
KEYS_FILE = Path(os.environ.get("WA_BOT_KEYS_FILE") or (ROOT / ".wa-bot-keys.json")).expanduser()


def generate_key() -> str:
    # 32 random bytes -> 64 hex characters
    return secrets.token_hex(32)


def main() -> None:
    keys = {
        "webuiApiKey": generate_key(),
        "apiApiKey": generate_key(),
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }

    tmp = KEYS_FILE.with_name(f"{KEYS_FILE.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(keys, fh, indent=2)
            fh.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, KEYS_FILE)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass

    print("Generated new API keys:")
    print(f"  Web UI API key: {keys['webuiApiKey']}")
    print(f"  API key:        {keys['apiApiKey']}")
    print(f"\nStored in: {KEYS_FILE}")
    print("Keys are only read by the bot and are not stored in wa-bot.config.json.")
    print("Restart the bot (or reload the Web UI config) if it is already running.")


if __name__ == "__main__":
    main()
