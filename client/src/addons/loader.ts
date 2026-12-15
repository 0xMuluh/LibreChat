import { request } from 'librechat-data-provider';
import type { HostOptions, AddonHost } from './host';
import { createHost, addonUrl } from './host';
import { addAddonSlots } from './registry';

export interface AddonModule {
  register(host: AddonHost): unknown;
}

/** One add-on from the startup config: its name and its capabilities the user holds. */
export interface StartupAddon {
  name: string;
  capabilities: string[];
}

/**
 * Imports a module from its source text. The module is fetched with the user's token, which an
 * `import()` of its URL would not send, so it is imported from a blob URL.
 */
export async function importModuleText(text: string): Promise<AddonModule> {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
  try {
    return (await import(/* @vite-ignore */ url)) as AddonModule;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Loads the browser module of each add-on and calls its `register(host)`. An add-on whose module
 * cannot be fetched, imported or registered is logged and left out; the others still load.
 */
export async function loadAddonModules(
  addons: StartupAddon[],
  options: Omit<HostOptions, 'name' | 'capabilities'>,
  importModule: (text: string) => Promise<AddonModule> = importModuleText,
): Promise<void> {
  for (const addon of addons) {
    try {
      const response = await request.authenticatedFetch(addonUrl(addon.name, 'client.js'));
      if (!response.ok) {
        throw new Error(`the module answered ${response.status}`);
      }
      const module = await importModule(await response.text());
      if (typeof module?.register !== 'function') {
        throw new Error('the module exports no register function');
      }
      const { host, slots } = createHost({ ...options, ...addon });
      await module.register(host);
      addAddonSlots(slots);
    } catch (error) {
      console.error(`[addons] The screens of ${addon.name} could not be loaded`, error);
    }
  }
}
