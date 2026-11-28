// The app's single set of AI-studio services. Importing this module (src/main.tsx does) plugs saved scripts into the indicator
// registry as `custom:<scriptId>`. Nothing heavy happens at import: the sandbox iframe is only created when a script is first used.

import { setCustomIndicatorResolver } from '../indicators/registry';
import { IndicatorSandbox } from './sandbox/host';
import { ScriptIndicators } from './scriptIndicators';
import { SCRIPTS_KEY, ScriptStore, SettingsStore } from './store';

export const scriptStore = new ScriptStore();
export const llmSettings = new SettingsStore();
export const sandbox = new IndicatorSandbox();
export const scriptIndicators = new ScriptIndicators(scriptStore, sandbox);

setCustomIndicatorResolver(
  (id) => scriptIndicators.resolve(id),
  (cb) => scriptIndicators.onChange(cb),
  (id) => {
    const st = scriptIndicators.status(id);
    return { name: scriptIndicators.nameOf(id), ...st };
  },
);

// another tab saved or deleted a script: re-read
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === SCRIPTS_KEY || e.key === null) scriptStore.notify();
  });
}
