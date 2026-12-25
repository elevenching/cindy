import type { onQuit } from '../lifecycle.js';

export function registerPluginRuntimeQuit(register: typeof onQuit, destroy: () => Promise<void>) {
  register('plugin-runtimes', destroy, 'async');
}
