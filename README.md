# WA Mod Bot

A WhatsApp moderation bot built with [Baileys](https://github.com/WhiskeySockets/Baileys). Detects and deletes profanity in groups, warns users via DM, and provides admin tools for group management.

## Features

- **Profanity filtering** — Auto-deletes messages containing bad words in 20+ languages, with suffix/prefix evasion detection and leet-speak normalization
- **Custom badwords** — Per-group word lists via `?addword`/`?removeword`
- **Warnings system** — Tracks warnings per user, auto-bans after reaching the limit (configurable)
- **Anti-spam** — Auto-mutes users sending 5+ messages in 5 seconds
- **Admin commands** — Warn, kick, ban, unban, mute, unmute via @mention or by replying to the target
- **Group rules** — Admins set rules with `?set-rules`; everyone can read them with `?rules`
- **Warning expiry** — Warnings can auto-expire after a configurable number of days
- **Ban enforcement** — Rejects rejoin attempts from banned users
- **Multi-language** — 8 languages supported (per-group setting)
- **Welcome messages** — Configurable welcome text for new members
- **Persistence** — All settings, bans, mutes, warnings and stats survive restarts (atomic, debounced writes)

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
- `settings.json` — Group settings (warn limit/decay, anti-spam, welcome, rules, ...)
- `langs.json` — Group language preferences
- `ignored.json` — Users exempt from moderation
- `custom_commands.json` — Per-group custom commands
- `stats.json` — Moderation counters
- `nonadmin.json` — Last "make me admin" request per group

Writes are atomic (temp file + rename) and coalesced, and are flushed on shutdown.

## Configuration

Set `LOG_LEVEL` (default `info`) to change log verbosity.

`warnDecayDays` and `rules` can be set with `?set-warndecay` / `?set-rules`,
via the config generator on the documentation site, or with `?import`.

## Development

```bash
npm test        # node:test unit tests
```

The GitHub Actions workflow runs a syntax check and the test suite on Node 18, 20 and 22.

## License

MIT
