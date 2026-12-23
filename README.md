# WA Mod Bot

A WhatsApp moderation bot built with [Baileys](https://github.com/WhiskeySockets/Baileys). Detects and deletes profanity in groups, warns users via DM, and provides admin tools for group management.

## Features

- **Profanity filtering** — Auto-deletes messages containing bad words in 20+ languages, with suffix/prefix evasion detection and leet-speak normalization
- **Custom badwords** — Per-group word lists via `?addword`/`?removeword`
- **Per-group allowlist & sensitivity** — Exempt words with `?addallowword`; tune detection with `?set-sensitivity low|normal|strict`
- **Anti-link / anti-invite** — Optional deletion of links and WhatsApp invite links (`?set-antilink`, `?set-antiinvite`)
- **Warnings system** — Tracks warnings per user, auto-bans after reaching the limit (configurable)
- **Anti-spam** — Auto-mutes users sending 5+ messages in 5 seconds
- **Admin commands** — Warn, kick, ban, unban, mute, unmute via @mention or by replying to the target
- **Group rules** — Admins set rules with `?set-rules`; everyone can read them with `?rules`
- **Warning expiry** — Warnings can auto-expire after a configurable number of days
- **Ban enforcement** — Rejects rejoin attempts from banned users
- **Multi-language** — 8 languages supported (per-group setting)
- **Welcome messages** — Configurable welcome text for new members
- **Persistence** — All settings, bans, mutes, warnings and stats survive restarts (atomic, debounced writes)
- **Bot owner protection** — A JID configured as `ownerJid` cannot be warned, kicked, banned or muted
- **Optional Web UI / API** — Authenticated control panel to edit config and approve/reject groups the bot was added to

## Installation

```bash
git clone https://github.com/martinsuii/wa-bot.git
cd wa-bot
npm install
npm start
```

On first run, scan the QR code with WhatsApp (Linked Devices) to pair. Credentials persist in `./auth/` for subsequent runs.

## Commands

### Public (anyone)
| Command | Description |
|---------|-------------|
| `!ping` | Test if the bot is alive |
| `!whoami` | Reply with your WhatsApp JID (use it as `ownerJid` in the config) |
| `!status` | Show connection status and uptime |
| `!help` | Show public commands |
| `?rules` | Show the group rules set by an admin |

### Admin (sender **and** bot must be admins, `?` prefix)

Targets can be given with an @mention **or** by replying to the user's message.

| Command | Description |
|---------|-------------|
| `?warn @user [reason]` | Send a warning DM to the user |
| `?warnings @user` | Show warning history for the user |
| `?resetwarnings @user` | Clear all warnings for a user (`?clearwarnings` alias) |
| `?kick @user` | Remove the user from the group |
| `?ban @user` | Ban the user (auto-reject rejoin) |
| `?unban @user` | Remove the ban on the user |
| `?unban all` | Clear the whole ban list for this group |
| `?mute @user <time> [s\|m\|h\|d]` | Auto-delete user's messages for duration |
| `?unmute @user` | Remove the mute |
| `?admins` | List the group's admins |
| `?addword <word>` | Add a group-specific badword |
| `?removeword <word>` | Remove a group-specific badword |
| `?addallowword <word>` | Exempt a word from profanity detection in this group |
| `?removeallowword <word>` | Remove a word from the group allowlist |
| `?set-sensitivity low\|normal\|strict` | Profanity matching sensitivity (default: normal) |
| `?set-antilink on\|off` | Delete messages containing links |
| `?set-antiinvite on\|off` | Delete messages containing WhatsApp invite links |
| `?set-lang <code>` | Set bot language for this group |
| `?set-warnlimit <n>` | Set warning limit before auto-punish (default: 3) |
| `?set-warndecay <days>` | Warnings expire after N days (0 = never) |
| `?set-rules <text>` | Set the group rules shown by `?rules` |
| `?set-antispam on\|off` | Toggle anti-spam |
| `?set-welcome <msg>` | Set welcome message (`{user}` = new member's name) |
| `?settings` | Show group configuration |
| `?help` | Show admin commands with available languages |

## Supported Languages

`en` English · `cs` Čeština · `es` Español · `de` Deutsch · `fr` Français · `pt` Português · `ru` Русский · `id` Bahasa Indonesia

## Data Files

All data stored in `./data/`:
- `banned.json` — Banned users per group
- `mutes.json` — Active mutes
- `warnings.json` — Warning history
- `custom_words.json` — Per-group custom badwords
- `allowed_words.json` — Per-group allowed words (moderation exemptions)
- `settings.json` — Group settings (warn limit/decay, anti-spam, welcome, rules, ...)
- `langs.json` — Group language preferences
- `ignored.json` — Users exempt from moderation
- `custom_commands.json` — Per-group custom commands
- `stats.json` — Moderation counters
- `nonadmin.json` — Last "make me admin" request per group
- `groups.json` — Approved, pending and blocked groups (Web UI approval)

Writes are atomic (temp file + rename) and coalesced, and are flushed on shutdown.

## Configuration

Set `LOG_LEVEL` (default `info`) to change log verbosity.

`warnDecayDays` and `rules` can be set with `?set-warndecay` / `?set-rules`,
via the config generator on the documentation site, or with `?import`.

On first run a `wa-bot.config.json` file is created in the project root (it is
gitignored). It contains no API keys.

```json
{
  "ownerJid": "1234567890@s.whatsapp.net",
  "groupApproval": { "enabled": true },
  "webui": {
    "enabled": false,
    "host": "127.0.0.1",
    "port": 3210,
    "basePath": "/"
  },
  "api": {
    "enabled": false,
    "host": "127.0.0.1",
    "port": 3211,
    "basePath": "/api"
  }
}
```

API keys are generated separately with the Python tool in the project root:

```bash
python3 generate_keys.py
```

It prints the Web UI key and the API key, and stores them in `.wa-bot-keys.json`
(mode 0600, gitignored). The bot only reads that file; keys are never stored in
`wa-bot.config.json` and cannot be edited from the Web UI or API. Run the tool
again to rotate both keys.

- **`ownerJid`** — Send `!whoami` to the bot in a DM to get your WhatsApp ID, then paste it here. The bot will never warn, kick, ban, mute or auto-moderate this JID.
- **`webui`** — Optional dashboard at `http://<host>:<port><basePath>/`. Log in with `webuiApiKey` from `.wa-bot-keys.json`. Its API lives under `<basePath>/api/...` with the same key.
- **`api`** — Optional standalone JSON API at `http://<host>:<port><basePath>/` using `apiApiKey`. Both servers may share a host/port; requests are matched by path and key.
- **`groupApproval`** — When enabled and Web UI or API is enabled, newly added groups stay `pending` until approved in the Web UI/API. Moderation is paused for pending groups. Rejecting a group makes the bot leave immediately, and it auto-leaves if added again later. Groups the bot was already in before the first run are approved automatically.

All Web UI and API values (including ports, bind hosts, base paths, keys and
`ownerJid`) can be edited from the Web UI or via the API. Changing server
settings reloads the HTTP server(s) without restarting the bot process.

### API authentication

Send the key as `X-API-Key: <key>`, `Authorization: Bearer <key>`, or `?key=<key>`.

Endpoints (relative to the API base path):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/status` | Connection status, uptime, group count, approval mode |
| `GET` | `/config` | Current configuration |
| `PUT` | `/config` | Update configuration (JSON body) |
| `GET` | `/groups` | Live + stored groups with approval status |
| `POST` | `/groups/approve-all` | Approve all pending groups |
| `POST` | `/groups/:jid/approve` | Approve/activate a group |
| `POST` | `/groups/:jid/reject` | Block a group and make the bot leave |
| `POST` | `/groups/:jid/unblock` | Remove a group from the blocked list |
| `POST` | `/groups/:jid/leave` | Leave a group (clears its approval state) |
| `GET` | `/groups/:jid/members` | Group subject and participant list |
| `POST` | `/send` | Send a text message to a JID or phone number |
| `POST` | `/send/:to` | Same as `/send` with the target in the path |
| `POST` | `/messages/send` | Alias for `/send` |
| `GET` | `/health` | Alias for `/status` |

`:jid` must be URL-encoded (e.g. `12345%40g.us`).

### Sending messages

`POST /send` accepts:

```json
{
  "to": "+1 (555) 123-4567",
  "text": "Hello from the API",
  "mentions": ["1234567890@s.whatsapp.net"]
}
```

`to` can be a full JID (`123@s.whatsapp.net`, `123@lid`, `123@g.us`) or a phone
number (separators and a leading `+` are allowed). `mentions` is optional. The
response includes the normalized target JID and the sent message id.

```bash
curl -X POST http://127.0.0.1:3211/api/send \
  -H "X-API-Key: <apiApiKey>" \
  -H "Content-Type: application/json" \
  -d '{"to":"+15551234567","text":"Hello from the API"}'
```

## Development

```bash
npm test        # node:test unit tests
```

The GitHub Actions workflow runs a syntax check and the test suite on Node 18, 20 and 22.

## License

MIT
