# Contributing

Thanks for helping. Bug reports, fixes and small features are all welcome; for anything large, open an issue first
so we can agree on the approach before you spend time on it.

Security problems go through the private report described in [SECURITY.md](SECURITY.md), not an issue.

## Setup

You need Node.js 22.19 or later and [Pi](https://pi.dev) (`npm install -g @earendil-works/pi-coding-agent`). For the
desktop app you also need Rust and [Tauri's prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run dev     # UI + API on 127.0.0.1:5186; open the access link it prints
npm test        # server tests
npm run typecheck
npm run build && npx tauri dev   # debug desktop app; runs server/ and dist/ from your working copy
```

To try things without touching your real Pi sessions and settings, point the console at scratch folders:

```bash
PI_CONSOLE_DATA=/tmp/pc-data PI_CODING_AGENT_DIR=/tmp/pc-agent PI_CONSOLE_PORT=5199 npm run dev
```

```powershell
$env:PI_CONSOLE_DATA = "$env:TEMP\pc-data"; $env:PI_CODING_AGENT_DIR = "$env:TEMP\pc-agent"; $env:PI_CONSOLE_PORT = 5199; npm run dev
```

Two things are still shared with your real setup: keys saved to the OS secret store use the same entry names
(`pi-console/<provider>`), so saving or removing one there changes your real key; and the console sees your
environment variables, including provider keys. Use **Saved in auth.json** for test keys, and leave provider
variables out of the scratch shell.

## Ground rules

- **The server has no npm dependencies.** `server/*.mjs` uses Node's standard library only, so the desktop app can
  run it from the installed copy without `node_modules`. The UI's dependencies live in `package.json` as usual.
- **Tests:** a bug fix comes with a test that fails before the fix. Tests use temp folders only, never your real
  Pi or console data. `npm test` and `npm run typecheck` must pass; CI runs them on Windows, macOS and Linux.
- **Secrets never reach the browser, a command line or a log.** Keys go through stdin or the environment; the page
  sees masked values. Read the **Safety** section of the README before changing the API, and keep the token, Host,
  Origin and `X-Pi-Console` checks on every new route.
- **Private features belong in a plugin** (see **Plugins** in the README), not in the core.
- **Builds you share contain no plugins and no local paths.** For the UI, use `npm run build:public`, which never
  includes plugins. For a desktop app, run `npx tauri build` with `PI_CONSOLE_PLUGINS` and `PI_CONSOLE_SOURCE_DIR`
  unset: the first builds plugin UIs in, the second stores your working-copy path in the app. Public releases are
  built by the release workflow from a `v*` tag, where neither is set.
- Keep changes small and focused, and match the code around you. Update the README when behaviour changes, and add
  a line to `CHANGELOG.md` under **Unreleased**.

## Pull requests

- Describe what changed and why, and how you checked it (tests, and the OS you tried it on).
- One topic per pull request.
- By contributing you agree that your work is licensed under the project's [MIT licence](LICENSE).
