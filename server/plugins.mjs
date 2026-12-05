// Plugins add private or optional features without changing the core. PI_CONSOLE_PLUGINS lists their folders
// (absolute paths, separated like PATH). A plugin folder holds:
//   server.mjs    default export: async (core) => ({ id, name, handle?, sessionContext? })
//                   handle({ method, path, url, body }) answers /api/plugins/<id><path>; return undefined for 404
//                   sessionContext(key) gives { cwd, name, appendSystemPrompt } for a session started "in" something
//   ui/index.tsx  optional, built into the page by vite.config.ts (see src/plugins.ts for its shape)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpError, readJson, paths, pluginDirs } from './util.mjs';

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const LOAD_TIMEOUT_MS = 15_000;

/** What a plugin may use from the core. Kept small: it is the plugin API. */
const core = () => ({ HttpError, readJson, dataDir: paths.dataDir, logsDir: paths.logsDir, home: paths.home });

/**
 * Loads every plugin. A plugin that fails is reported (in /api/info and the server log), not fatal: the console
 * still starts without it.
 */
export async function loadPlugins(dirs = pluginDirs(), { timeoutMs = LOAD_TIMEOUT_MS } = {}) {
  const loaded = [];
  const errors = [];
  for (const dir of dirs) {
    try {
      const file = path.join(dir, 'server.mjs');
      if (!fs.existsSync(file)) throw new Error(`no server.mjs in ${dir}`);
      const mod = await import(pathToFileURL(file).href);
      if (typeof mod.default !== 'function') throw new Error(`${file} must export a default function`);
      // every API route waits for the plugins, so one that never finishes loading must not hold them all up
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`did not finish loading in ${timeoutMs / 1000} s`)), timeoutMs);
      });
      const p = await Promise.race([mod.default(core()), timeout]).finally(() => clearTimeout(timer));
      if (!p || !ID_RE.test(p.id ?? '')) throw new Error(`${file}: id must be lowercase letters, digits and dashes`);
      if (loaded.some((x) => x.id === p.id)) throw new Error(`${file}: a plugin with id "${p.id}" is already loaded`);
      loaded.push({ ...p, name: String(p.name || p.id), dir });
    } catch (e) {
      console.error(`[pi-console] plugin ${dir} not loaded: ${e.message}`);
      errors.push({ dir, error: e.message });
    }
  }
  return { loaded, errors };
}
