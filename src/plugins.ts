import type { ComponentType } from 'react';
import plugins from 'virtual:pi-console-plugins';
import type { NewSessionDefaults } from './components/NewSessionDialog';

/** Props a plugin's tab gets. */
export type PluginViewProps = { home: string; onNewSession: (d: NewSessionDefaults) => void };

/** Health of Claude Code's user-scope MCP servers by name, as another tool last checked it; shown in the MCP tab. */
export type McpHealth = { source: string; checkedAt?: string; byName: Record<string, string> };

/**
 * The default export of a plugin's ui/index.tsx (built in from PI_CONSOLE_PLUGINS by vite.config.ts). `id` matches
 * the plugin's server.mjs, and its parts show only while the server reports that plugin loaded.
 */
export type UiPlugin = {
  id: string;
  tab?: { label: string; View: ComponentType<PluginViewProps> };
  mcpHealth?: () => Promise<McpHealth | null>;
};

export const uiPlugins: UiPlugin[] = plugins;

/** Tab id of a plugin's tab, kept apart from the core tab names. */
export const pluginTab = (id: string) => `plugin-${id}`;
