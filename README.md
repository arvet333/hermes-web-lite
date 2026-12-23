# hermes-web-lite

A lightweight web client for [Hermes Agent](https://github.com/NousResearch/hermes-agent) — one HTML file, no build step.

Made for people who find the official client heavier than they need and use Hermes Agent for personal, single-user work.
Everything is tuned for Apple devices (iPhone, iPad, Mac): if it looks or behaves oddly in another browser, that is expected — this client is not guaranteed to work everywhere.

- Single-file client (`client/index.html` + `marked.min.js`), no frameworks, no bundler, no build.
- Dark theme, smooth animations, live streaming answers, tool cards, command approvals and clarify prompts.
- Sessions and projects, search, drafts, read-state synced across devices, live progress of runs started from another device or from Telegram.
- Installable as an app on iOS/iPadOS/macOS: add an icon to the home screen (or Dock) and it opens like a native app.

<p align="center">
  <img src="docs/screenshots/desktop.png" width="300" alt="Desktop view">
  <img src="docs/screenshots/mobile.png" width="90" alt="iPhone view">
</p>

<p align="center"><sub>Screenshots are rendered on the built-in demo stand (fake chats, English labels).</sub></p>

## Install with your agent

The easiest way: send this repository link to your Hermes Agent and ask it to install the client — and to translate the UI labels into your language:

> Install this client for me: https://github.com/arvet333/hermes-web-lite — and translate the button labels and messages into English.

The agent can clone the repo, set up the service and check that it responds. Manual steps below.

## Requirements

- Hermes Agent with the gateway running and `platforms.api_server` enabled (`API_SERVER_KEY` set in `~/.hermes/.env`, api_server on port 8642).
- Python 3.9+ for `serve.py` (standard library only, no dependencies).
- On the client: Safari on iOS/iPadOS/macOS is the primary target.

## Quick start

```bash
git clone https://github.com/arvet333/hermes-web-lite
cd hermes-web-lite
python3 serve.py            # serves on 0.0.0.0:8080
```

Open `http://<server-ip>:8080` on your phone or computer in the same private network.

`serve.py` gives the client the API key itself (`GET /session.json`), but only to local/private-network addresses — so on your home network there is nothing to type in. From a public address the connect screen appears and asks for the api_server URL and `API_SERVER_KEY` manually.

### Use it as an app

- **iPhone / iPad (Safari):** Share → Add to Home Screen.
- **macOS (Safari):** File → Add to Dock.

The client ships a `manifest.json` and icons, so it launches full-screen like an app. `serve.py` reads `index.html` from disk on every request: after editing the client just reload the page; restart the service only after editing `serve.py`.

### systemd unit example

```ini
[Unit]
Description=hermes-web-lite
After=network.target

[Service]
WorkingDirectory=/path/to/hermes-web-lite
ExecStart=/usr/bin/python3 serve.py
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Running it as a separate service (not inside the gateway process) keeps the client alive when the gateway restarts.

## Configuration

Everything has sensible defaults; override with environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Port of the static/client server |
| `HERMES_HOME` | `~/.hermes` | Hermes Agent data directory (`state.db`, `projects.db`, `.env`) |
| `HERMES_BIN` | found in `PATH`, else `~/.local/bin/hermes` | Hermes CLI binary (used for `gateway attach`) |
| `CLIENT_DIR` | `./client` next to `serve.py` | Where the static client files live |
| `HERMES_STATE_DB` | `$HERMES_HOME/state.db` | Sessions/messages database |
| `HERMES_PROJECTS_DB` | `$HERMES_HOME/projects.db` | Projects database |
| `LIVE_FILE` | `./live_runs.json` | Shared registry of live runs |
| `DEBUG_LOG` | `./live_debug.log` | Small request log |
| `UI_DIAG` | `./ui-diag.log` | Client-side diagnostics log (`POST /diag`) |
| `HERMES_MEDIA_ALLOW_DIRS` | empty | Extra directories that `GET /media` may serve besides the Hermes cache dirs (separated by `:` / `,`) |

## Security notes

- `serve.py` is a companion for a **personal** Hermes Agent on a private network. It never exposes the gateway API itself (8642 stays on loopback).
- `/session.json` returns the API key only to loopback/private-network clients; public requests get `403`.
- Do not publish port 8080 to the open internet as is. If you need remote access, use a VPN (Tailscale/WireGuard) or an HTTPS reverse proxy.
- Rendered model output is sanitized with an allowlist of tags and attributes.
- `GET /media?path=…` (local network only) serves agent attachments (`MEDIA:/abs/path` lines in replies) from the Hermes cache dirs only — resolved real paths must stay inside those roots, credential-like names (`.env*`, `*.db`, `*.pem`, `*.key`) are refused. Only raster images, audio and video are served inline; everything else is sent as `attachment` so an agent-written HTML page can never open on the client's origin.

## What's in the repo

| Path | What it is |
|---|---|
| `client/index.html` | The whole client: UI, state, streaming, session management |
| `client/manifest.json`, `client/icon-*`, `favicon.*` | Icons and manifest for "Add to Home Screen" / Dock |
| `serve.py` | Static server + API proxy: WebSocket proxy to the gateway (`/ws`), live-runs registry, key auto-login, project/session helpers |
| `mock2.py` | Fake api_server on the standard library with the same event format — to work on the UI without a live agent and without spending tokens |
| `demo.py` | Demo stand: pre-recorded English chats + the real client on one port — no Hermes needed (`python3 demo.py 8081`, open `http://127.0.0.1:8081/?api=1`) |
| `tools/screenshots.mjs` | Regenerates `docs/screenshots/*.png` from the demo stand with headless Chromium |
| `tests/` | jsdom test suite against the mock server (`tests/README.md`) |
| `tools/livecheck.mjs` | Automatic live check against a running server |
| `livetest.sh`, `partest.sh` | Small curl scripts for the SSE event stream |
| `docs/ws-protocol-notes.md` | Notes on the Hermes gateway WebSocket protocol (in Russian) |
| `make_icon.py`, `make_icon_photo.py` | Redraw app icons (Pillow) |

## Development and testing

```bash
# Demo stand: fake chats, no agent needed (open the printed URL):
python3 demo.py 8081

# UI against the mock api_server:
MOCK_DELAY=1 MOCK_SEED=180 python3 mock2.py 8643
# then open client/index.html?srv=http://127.0.0.1:8643&key=mock-key-0123456789abcdef

# Regenerate README screenshots (needs demo.py running and a local chromium):
node tools/screenshots.mjs

# Automated suite (no browser, no network):
cd tests && npm install && node run.mjs

# Live check against a running server (jsdom):
node tools/livecheck.mjs [session_id] [--seconds=6]
```

## Compatibility

Tested with Hermes Agent 0.23.x. The client talks to Hermes Agent's internal `api_server` / gateway protocol, which can change between releases — after a Hermes update something may need adjusting. UI labels are in Russian by default; ask your agent to translate them (or edit `client/index.html` directly).

## License

MIT — see [LICENSE](LICENSE).
