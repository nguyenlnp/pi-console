# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

## 0.1.0 - not released yet

First public release. Built and tested on Windows; the macOS and Linux code paths are covered by tests with faked
tools but have not been run on those systems yet.

### Added

- Sessions: every Pi session on the computer, live runs of several at once over Pi's RPC mode, groups and nesting,
  archiving of old sessions, a trash.
- Usage: cost and tokens by day, model, session and folder, and credit left at providers that publish it.
- Providers: sign-in and API keys through Pi's own SDK; keys in the OS secret store (Windows Credential Manager,
  macOS Keychain, Linux Secret Service), in `auth.json`, or read by a command.
- Editors for Pi's settings, custom endpoints (`models.json`), MCP servers and skills.
- Plugins for private features (`PI_CONSOLE_PLUGINS`).
- Two themes, Neutral and nguyenlnp, each with night mode.
- Desktop app (Tauri v2) that starts and stops the local server: a Windows installer, and macOS and Linux bundle
  targets that have not been built yet.
- Local API protected by an access token, Host, Origin and CSP checks.

### Known limits

- `/tree` navigation inside a session has no UI yet.
- Project-scope skills (`.pi/skills`, `.agents/skills`) are not listed.
- The skills page estimates tokens as characters / 4, which can be well under the real count.
- Setting a provider's environment variable for your user is Windows-only.
