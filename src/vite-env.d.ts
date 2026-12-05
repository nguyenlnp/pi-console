/// <reference types="vite/client" />

declare module 'virtual:pi-console-plugins' {
  const plugins: import('./plugins').UiPlugin[];
  export default plugins;
}
