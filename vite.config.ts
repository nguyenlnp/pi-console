import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
// @ts-expect-error plain ESM server module
import { createApi } from './server/api.mjs';
// @ts-expect-error plain ESM server module
import { consolePort, pluginDirs } from './server/util.mjs';

const PORT: number = consolePort();
const ROOT = path.dirname(fileURLToPath(import.meta.url));

/** The Node API runs as Vite middleware in dev. */
function piConsoleApi(): Plugin {
  return {
    name: 'pi-console-api',
    configureServer(server) {
      const api = createApi();
      server.middlewares.use(api);
      server.httpServer?.once('listening', () => server.config.logger.info(`  Pi Console access link: http://127.0.0.1:${PORT}/#token=${api.token}`));
      server.httpServer?.once('close', () => api.shutdown());
    },
  };
}

/** `virtual:pi-console-plugins`: the default exports of the ui/index.tsx of each folder in PI_CONSOLE_PLUGINS. */
function piConsolePlugins(files: string[]): Plugin {
  const ID = 'virtual:pi-console-plugins';
  return {
    name: 'pi-console-plugins',
    resolveId: (id) => (id === ID ? `\0${ID}` : undefined),
    load: (id) =>
      id === `\0${ID}`
        ? files.map((f, i) => `import p${i} from ${JSON.stringify(f.replaceAll('\\', '/'))};`).join('\n') + `\nexport default [${files.map((_, i) => `p${i}`).join(', ')}];\n`
        : undefined,
  };
}

// `--mode public` (npm run build:public) never builds plugins in: use it for anything you share, since a plain build
// includes the UI of every plugin PI_CONSOLE_PLUGINS lists at build time
export default defineConfig(({ mode }) => {
  const uiDirs = (mode === 'public' ? [] : (pluginDirs() as string[])).map((d) => path.join(d, 'ui')).filter((d) => fs.existsSync(path.join(d, 'index.tsx')));
  if (uiDirs.length) console.log(`Pi Console: building in plugin UI from ${uiDirs.join(', ')}`);
  return {
    plugins: [react(), piConsoleApi(), piConsolePlugins(uiDirs.map((d) => path.join(d, 'index.tsx')))],
    resolve: {
      alias: { '@pi-console/plugin-api': path.join(ROOT, 'src', 'plugin-api.ts') },
      // plugin folders have no node_modules of their own: they use the console's React
      dedupe: ['react', 'react-dom'],
    },
    server: { host: '127.0.0.1', port: PORT, strictPort: true, fs: { allow: [searchForWorkspaceRoot(ROOT), ...uiDirs] } },
    preview: { host: '127.0.0.1', port: PORT, strictPort: true },
    build: { outDir: 'dist', emptyOutDir: true },
  };
});
