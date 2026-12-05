# Pi Console

A desktop app and local web console for the [Pi coding agent](https://pi.dev): see every Pi session on this PC, run several at once,
file them into groups or nest them under each other, see what they cost, connect providers and API keys, edit Pi's
settings and custom endpoints, manage MCP servers and skills, and take plugins for private features. Two themes, each
with night mode: Neutral (the default) and nguyenlnp, the author's look; pick one on the Settings page.

Pi Console is an unofficial community project: it is not made by, endorsed by or affiliated with the Pi project.

![Sessions page: sessions listed by working folder, one with a nested session, beside an open session](docs/screenshots/sessions.png)

## Getting started

You need [Node.js](https://nodejs.org) 22.19 or later and Pi itself:

```bash
npm install -g @earendil-works/pi-coding-agent
```

You don't have to sign in to a provider first: the console's **Providers** tab can do that.

**Desktop app.** Download it from [Releases](https://github.com/nguyenlnp/pi-console/releases), or build it yourself
(below):

- Windows x64: `Pi.Console_<version>_x64-setup.exe`. It installs for your user only, so it needs no admin rights.
- macOS on Apple Silicon: the `.dmg`. There is no Intel build yet.
- Linux x64: the `.deb` or the AppImage.

The installers are not code-signed yet, so Windows SmartScreen (**More info**, then **Run anyway**) and macOS
Gatekeeper warn before the first start. The app starts the console's local server, opens it in a window, and stops the
server when you quit. Node.js must be on `PATH`.

**From source, in a browser:**

```bash
npm install
npm run build && npm start      # built UI + API on 127.0.0.1:5186 (or PI_CONSOLE_PORT); prints the access link
```

Open the access link it prints. Other commands:

```bash
npm run dev          # Vite + API middleware on 127.0.0.1:5186 (or PI_CONSOLE_PORT); prints the access link
npm run link         # prints the access link again
npm test             # server tests, temp folders only
npx tauri build      # desktop app in src-tauri/target/release/bundle: NSIS installer on Windows, .app + .dmg on macOS, .deb + AppImage on Linux
```

Building the desktop app needs Rust and [Tauri's prerequisites](https://v2.tauri.app/start/prerequisites/). It also
writes `THIRD_PARTY_NOTICES.md` (the licences of everything bundled for that OS) and ships it with `LICENSE` in the
app.

## How it works

**Access link.** The API answers only requests that carry its access token, so other programs and other users on
the computer cannot drive it (the Host, Origin and `X-Pi-Console` checks stop web pages, not local programs). The
token is made on the first start, kept in the file `token` in the data folder (readable only by you; see
[Configuration](#configuration)), and reaches the
page through the link `http://127.0.0.1:5186/#token=...`, which the desktop app opens for you. In a browser, open the
link that `npm run link` prints; the page keeps the token for that address and removes it from the address bar.
The browser can still keep the link in its history (and a synced browser uploads it); the token
works only on this computer, but delete the token file to make a new one at the next start if that worries you.
If the token file is owned by or open to another account (owner, or mode other than 600; on Windows, an owner or an
access-list entry other than you, SYSTEM and Administrators), the server refuses to start and says so: delete the file
to get a new, private one. A new token file is created private (mode 600; on Windows with its access list given in
the call that creates it), and on Windows the file is held locked from the check to the read. A data folder that Pi
Console creates is limited to you right after it is made. An existing one that other accounts can open (a shared
drive set with `PI_CONSOLE_DATA`, or a profile folder shared with another account) is used, with a **Data folder not
private** chip in the top bar: the token stays private, but sessions in the trash, settings backups and groups there
are open to those accounts. Hover the chip for the commands that make the folder private (`icacls ... /reset`, then
`icacls ... /inheritance:r /grant:r ...` on Windows; `chmod 700` elsewhere), or, for a folder another account owns,
set `PI_CONSOLE_DATA` to one of your own. POSIX ACLs (`chmod +a`, `setfacl`) are not checked, only owner and mode.

The desktop app is a small Tauri v2 shell. It reuses a server already running on its port (unless that server runs older
code than `server/` on disk and no session is working: then it stops it and starts a fresh one), or starts
`node server/serve.mjs` hidden (log: `logs/server.log` in the data folder). On quit it stops the server it
started, **unless a Pi session is still working**: then the server keeps running so the work finishes, and the next
launch reconnects. Before it trusts a server on that port it asks it to prove it knows the token (an HMAC of a fresh random
nonce), so a program that grabbed the port never gets the token or the window. The exe runs `server/` and `dist/` from
the copy the installer bundles; `PI_CONSOLE_DIR` overrides that at run time, and a build made with
`PI_CONSOLE_SOURCE_DIR` set (for example `$env:PI_CONSOLE_SOURCE_DIR = (Get-Location); npx tauri build`) runs them from
that working copy instead, so `server/` changes apply without a rebuild. Debug builds use the source folder. Node.js must be on `PATH`
(Pi needs it anyway); the server has no npm dependencies. On macOS and Linux the app adds the `PATH` of your login
shell (`$SHELL -ilc`), because an app opened from the Finder or a desktop menu does not get it, and node and pi are
usually installed in folders only that `PATH` has (Homebrew, nvm, `~/.local/bin`).

**Platforms.** 0.1 is tested on Windows. The release workflow also builds the macOS (Apple Silicon) and Linux (x64)
apps, but they have not been opened on those systems yet. CI runs the server tests and builds the browser UI on all
three systems. The macOS and Linux code paths (data folder, secret stores) are covered by tests with faked tools. Building the desktop app on Linux needs Tauri's system packages (WebKitGTK and
friends; see Tauri's prerequisites).

**Updating:** the page is served from `dist/` and updates on reload, but the server only picks up `server/` changes
when it restarts. A server older than its files says so in `/api/info` (`stale`), and the console shows a banner with
**Restart server** (refused while a session is working; open Pi processes close, their sessions reopen with a click).
The topbar shows today's and the last 30 days' API cost; click it for the Usage tab.

## Configuration

Everything has a default; set environment variables only to change it. The desktop app and the server read the same
ones, and the desktop app passes them on to the server it starts.

| Variable | Default | What it sets |
|---|---|---|
| `PI_CONSOLE_PORT` | `5186` | Port of the server, `npm run dev`, `npm run link` and the desktop app (1-65535; anything else stops them, `npm run build` too) |
| `PI_CONSOLE_DATA` | see below | The data folder: access token, groups (`meta.json`), trash, backups, logs. An absolute path to a folder only you can write to |
| `PI_CONSOLE_DIR` | installer's copy | Desktop app only: folder holding `server/` and `dist/` |
| `PI_CONSOLE_SOURCE_DIR` | none | Set when building the desktop app: run `server/` and `dist/` from that working copy. For your own builds only: the path is stored in the app, so never set it for a build you share |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi's own folder (settings, `auth.json`, `models.json`) |
| `PI_CODING_AGENT_SESSION_DIR` | `<agent dir>/sessions` | Where Pi keeps sessions |
| `PI_CLI` | Pi's global npm install | Path to Pi's `cli.js` |
| `PI_CONSOLE_PLUGINS` | none | Plugin folders (see [Plugins](#plugins)); read by the server and by `npm run build` |

Without `PI_CONSOLE_DATA`, the data folder is the user's own (a relative `XDG_DATA_HOME` or `LOCALAPPDATA` is skipped;
a relative `PI_CONSOLE_DATA` or `PI_CONSOLE_PLUGINS` stops the server and the build):

- Windows: `%LOCALAPPDATA%\pi-console`
- macOS: `~/Library/Application Support/pi-console`
- Linux: `$XDG_DATA_HOME/pi-console`, else `~/.local/share/pi-console`

## How it talks to Pi

| Need | How |
|---|---|
| Session list | Reads `~/.pi/agent/sessions/**/*.jsonl` (header, name, prompts, model, cost), cached by mtime/size |
| Open / run a session | One `pi --mode rpc` child per open session (`--session <file>`, or a fresh one with `--name`, `--model`, `--thinking`). Commands and events are JSONL on stdin/stdout, split on LF only, as the RPC docs require |
| Streaming | The server rebuilds the in-flight assistant message from `message_update` deltas and running tools, so a window that opens mid-run sees the current state; the UI gets every event over one SSE stream (`/api/events`) |
| Steer / queue / stop | RPC `steer`, `follow_up`, `clear_queue` + `abort`; `!cmd` runs the RPC `bash` command (`!!cmd` keeps it out of context) |
| Fork, clone, compact, export, rename, model, thinking | The RPC commands of the same names |
| Extension dialogs | `extension_ui_request` select/confirm/input/editor become dialogs; answers go back as `extension_ui_response` |
| Sessions open in a terminal | A file changed in the last 3 minutes that no console process owns is marked **open elsewhere**: read-only, with Fork a copy (`pi --fork`) or Open anyway |

The console strips `PI_SESSION_FILE` and the other `PI_*` identity variables before starting Pi, so it can be
launched from inside a Pi session without the children thinking they are that session.

## Groups and nesting

Where a session shows in the tree, first match wins:

1. a placement made here (drag onto a group or a session, or **Move or nest…**), stored in
   `meta.json` in the data folder;
2. Pi's own parent link: `parentSession` in the session header, written by fork, clone and by **New session nested
   under this** (the console sends `new_session` with `parentSession`, so the link lives in Pi's data too);
3. otherwise its working folder.

Groups nest; deleting a group moves its sessions and subgroups up one level. Cycles are refused. Drop a session on
**Folders** (or on its own folder row) to send it back to its folder. Delete moves the file to `trash/` in the data folder.

Drag and drop needs the desktop shell's native file-drop handler off (`disable_drag_drop_handler` in
`src-tauri/src/main.rs`): on Windows, WebView2 otherwise never delivers HTML5 drop events to the page.

**+ Folder** creates a working folder on disk (or adds an existing one) and lists it under Folders before it holds a
session; the folder menu has *New session here*, *Show in Explorer*, and *Remove from the list* (never deletes it).
The new-session dialog also creates a missing working folder.

## Archiving old sessions

**Clean up…** archives sessions not touched for 7 days to a year: *unused* (one prompt or none), *short* (N prompts or
fewer) or any. Pinned sessions, sessions open here or in a terminal, and (unless ticked) sessions filed in a group or
nested by hand are never picked. Untick any before archiving. *Keep doing this automatically* saves the rule in
`meta.json`; it runs when the list loads, at most every 10 minutes, and leaves alone sessions you unarchived by hand.
Archiving only hides a session here; **Archived** shows them, with *Unarchive all*.

## Usage

![Usage tab: total cost, tokens and a per-day chart for the last 30 days](docs/screenshots/usage.png)

The **Usage** tab totals cost and tokens by the local day each model call was made (from the usage on every
assistant message and compaction in the session files, so terminal sessions count too): Today, Yesterday, 7 or 30
days, this or last month, this year, all time, or a custom date range, with a per-day chart, cost by model, and the
top sessions or folders. The Sessions rail shows today, 7-day and 30-day totals; click them to open Usage.

Costs refresh by themselves shortly after each reply finishes in a session open here, when the session list changes,
and every two minutes (for sessions run in a terminal); **Refresh** on Usage, or the refresh icon in the Sessions
rail, rereads the files at once. **Credit left at providers** asks the providers that publish a balance for an
ordinary API key (OpenRouter: bought, used and per-key spend; DeepSeek; Moonshot; Vercel AI Gateway) using the key Pi
would use, and links to the billing page of the rest (Anthropic, OpenAI, Google, Groq, xAI, ...), whose balance needs
an admin key or the web console. Balances under $1 show in red. Pi's per-call cost is an estimate and can differ
from what a provider bills.

## Providers and API keys

The **Providers** tab lists every provider Pi knows (44 built in, plus `models.json` ones) and where each one's
credential comes from right now: a stored key, a sign-in, a command, the system's secret store, an environment
variable, or `models.json`. It works through Pi's own SDK (`ModelRuntime` from the installed Pi), so sign-in and key
entry run the same code as `/login` and write the same `auth.json`:

- **Sign in with an account** (OAuth or device code: Claude Pro/Max, ChatGPT, Copilot, SuperGrok, Kimi, Meta,
  OpenRouter, ...). The sign-in page opens in the browser; device codes are shown with a copy button.
- **API key**, from one of three sources:
  - *The system's secret store* (the default where there is one): the key is stored encrypted for your account,
    and `auth.json` only gets the command that reads it. Removing the key deletes the entry. The key never goes on a
    command line, where other users could see it.
    - Windows Credential Manager: `!"C:\Windows\System32\...\powershell.exe" -NoProfile -NonInteractive
      -EncodedCommand ...`, a short read-only script with the key's name built in, so there is no script file that
      someone could swap, and nothing breaks when the app moves. Only that exact script is recognised as a stored key
      (`tools/wincred.ps1`, run by the server, writes and deletes).
    - macOS Keychain: `!security find-generic-password -s pi-console/<provider> -a pi -w` (written with
      `security -i`, the key as hex on its input, then read back to confirm). Keys of printable ASCII up to 1500
      characters; macOS may ask once to let `security` read the item.
    - Linux Secret Service (GNOME Keyring, KWallet) through `secret-tool` from libsecret (package `libsecret-tools`
      on Debian/Ubuntu): `!secret-tool lookup service pi-console provider <provider>`. Offered only when
      `secret-tool` is on `PATH`; it also needs an unlocked keyring, so it does not work on a server without a
      desktop session.
  - *Saved in auth.json*, plain text, like `/login`.
  - *A command* Pi runs when it needs the key (`!command`), with examples for 1Password, Bitwarden, Azure Key Vault,
    AWS Secrets Manager, Google Secret Manager, HashiCorp Vault, Doppler, Infisical, pass and macOS Keychain, and a
    **Test the command** button that reports length and first characters only.
  Providers that need more than a key (Cloudflare account IDs, the Bedrock auth method) ask for it in the same dialog,
  because the questions come from Pi's provider code.
- **Environment variables**: the exact names each provider reads, found by asking its auth code (not a hard-coded
  table), whether each is set for this console and for your Windows user, and Set/Remove for the Windows user
  (the value travels to PowerShell through the environment, never the command line).
- **Test** sends "Reply with OK" to the provider's cheapest available model (usually a fraction of a cent) and shows
  the answer, time and cost, or the provider's error.
- Remove / sign out deletes only the stored credential, like `/logout`.

Secrets never reach the browser: stored keys show as `sk-…abcd`, commands are shown (they are not secrets).

### Custom endpoints and proxies (`models.json`)

Presets for Ollama, LM Studio, vLLM, llama.cpp, LiteLLM, any OpenAI- or Anthropic-compatible server, and "route a
built-in provider through a proxy" (base URL only). The key can be the key itself, `$ENV_VAR`, or `!command`;
**Ask the server** lists models from its `/models` endpoint. Literal keys and header values are masked like MCP
secrets, and every write keeps a backup.

## Settings

The **Settings** tab edits `settings.json` (yours, or a project's `.pi/settings.json`) with a form generated from
Pi's own `settings.schema.json`, grouped like Pi's settings reference: models and thinking (default model, models to
cycle, per-model thinking levels), agent behaviour, compaction, cost and caching, network and retries, images,
resources, shell and updates, and the terminal UI. Only changed keys are written; **reset** removes a key so Pi's
default applies. Settings Pi reads only from user settings are locked in project scope. Keys Pi does not know are
flagged: a `models` list (the old name of `enabledModels`, which Pi 1.8 ignores) gets a one-click rename.

## MCP servers

Edits `~/.pi/agent/mcp.json` (and a project's `.pi/mcp.json` when a project folder is set): add, edit, switch on/off,
exposure (`codemode`, `deferred`, `direct`, `hidden`), remove. **Check connections** runs `pi mcp list`.
**Bring over from Claude Code** copies chosen user-scope servers from `~/.claude.json`, with another tool's last health
check beside each when a plugin provides one; SSE servers are refused because Pi does not support that transport.
Env values and headers never reach the browser: the UI sees `••••`, and saving `••••` keeps the stored value.
Each write keeps a backup in `backups/` in the data folder.

## Skills

Lists what Pi discovers (`~/.pi/agent/skills`, `~/.agents/skills`, folders in the `skills` setting) with the same
rules Pi applies: a folder with `SKILL.md` ends the walk, no description means not loaded, first name wins.
Switches write Pi's own override syntax to `skills` in `~/.pi/agent/settings.json`:

- off: `-<absolute skill folder>`; on again: the entry is removed, or `+<folder>` when a pattern still hides it;
- **Turn off by pattern**: `!glob` entries, with suggestions for large name families (for example `!**/*-automation`).

Both were checked against Pi 1.8.0 itself (`get_commands` over RPC). The page estimates the tokens the skill list
adds to **every** request (characters / 4, which can be well under the real count). A few thousand skills can fill
a 200k-token context on the first request.

## Plugins

Features that are private or not for everyone come as plugins. `PI_CONSOLE_PLUGINS` lists their folders (absolute
paths, separated like `PATH`); without it the console has none. A plugin folder holds:

- `server.mjs`, whose default export is `async (core) => ({ id, name, handle?, sessionContext? })`. `core` gives
  `HttpError`, `readJson`, `dataDir`, `logsDir` and `home`. `handle({ method, path, url, body })` answers
  `/api/plugins/<id>/...` (return `undefined` for 404); those routes pass the same token, Host, Origin and
  `X-Pi-Console` checks as every other route. `sessionContext(key)` returns `{ cwd, name, appendSystemPrompt }` for a
  session started "in" something the plugin knows.
- `ui/index.tsx` (optional), built into the page by `npm run build` / `npm run dev` when `PI_CONSOLE_PLUGINS` is set
  then. **A build includes the UI of every plugin listed at build time**: build anything you share with
  `npm run build:public`, which never includes plugins. Its default export is a `UiPlugin` (`src/plugins.ts`): a tab, and optionally MCP health for the MCP tab. It
  imports React and `@pi-console/plugin-api` (`src/plugin-api.ts`) from the console; it has no `node_modules` of its
  own.

A plugin's parts show only while the server reports it loaded. One that fails to load (a missing setting, an error
in `server.mjs`, not finishing within 15 s) is listed in `/api/info` and the server log, the top bar says so, and the console runs without it.
A plugin runs with your rights, like any program you start: only list folders you trust and only you can write to.

## Safety

The server listens on 127.0.0.1 only. Every `/api/` request needs the access token (see above); the API also answers
only a local `Host`, refuses cross-site requests, and every write needs `X-Pi-Console: 1` and a local (or Tauri)
`Origin`. Pages are served with a Content-Security-Policy that blocks remote images, scripts and framing, so a model
reply cannot load a tracking image or put the console in a frame. Keys in MCP arguments and URLs, proxy passwords in
settings and literal keys in custom endpoints show masked; a stored endpoint key is sent only to its saved base URL;
removing a key also blanks it out of the backups. **Trash…** in the Sessions rail empties the deleted-session trash. Session paths are checked
to be inside Pi's sessions folder; open-in-Explorer and open-link take only existing paths and http(s) links.

## Files

`server/` (`api.mjs` routes, `rpc.mjs` Pi process manager, `sessions.mjs` scanner, `meta.mjs` groups,
`mcp.mjs`, `skills.mjs`, `plugins.mjs`, `serve.mjs`), `src/` (React UI; `styles/tokens.css` holds both themes,
`palette.ts` and `public/theme.js` pick one), `src-tauri/` (desktop shell).

## Not done yet

- `/tree` navigation inside a session (RPC `get_tree` is wired on the server, no UI yet).
- Project-scope skills (`.pi/skills`, `.agents/skills` up the tree) are not listed.
- The macOS and Linux apps are built but have not been run yet, and their secret stores have not been tried (see
  **Platforms**). Setting a provider's
  environment variable for your user is Windows-only; on macOS and Linux the dialog says to put it in your shell
  profile.

## Contributing and licence

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md), and report security problems privately as
[SECURITY.md](SECURITY.md) describes. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

MIT licence, see [LICENSE](LICENSE). The desktop app's bundle identifier is `com.nguyenlnp.pi-console`, after the
author's domain.
