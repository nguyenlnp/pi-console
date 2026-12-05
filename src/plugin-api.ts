// What a plugin's ui/index.tsx imports, as '@pi-console/plugin-api' (an alias in vite.config.ts). Plugins build
// against this file only, so change it with care.
export { api, ago, shortPath } from './api';
export { Icon, useAction } from './components/ui';
export type { Meta } from './types';
export type { NewSessionDefaults } from './components/NewSessionDialog';
export type { UiPlugin, PluginViewProps, McpHealth } from './plugins';
