import { Router } from 'express';
import { logger, registerExtensionCapability } from '@librechat/data-schemas';
import type { Express, RequestHandler } from 'express';
import type {
  AppConfig,
  ExtensionAuditAction,
  ExtensionCapability,
  RecordAuditEntryInput,
} from '@librechat/data-schemas';
import type { GetAppConfigOptions } from '~/app/service';
import { hooks } from './registry';

/** What the server hands to the loader. */
export interface AddonCore {
  app: Express;
  getAppConfig: (options?: GetAppConfigOptions) => Promise<AppConfig | undefined>;
  models: typeof import('mongoose').models;
  recordAuditEntry: (input: RecordAuditEntryInput) => Promise<unknown>;
  requireJwtAuth: RequestHandler;
  /** Resolves an add-on's specifier; the server passes its own `require`. */
  load: (specifier: string) => unknown;
}

type Hooks = typeof hooks;
type HookFn<K extends keyof Hooks> = Hooks[K][number]['fn'];

/**
 * The `ctx` an add-on's `register(ctx)` receives. What it registers takes effect only once
 * `register` has finished, so an add-on that fails to load leaves nothing behind.
 */
export function createAddonContext(name: string, core: AddonCore) {
  const pending: Array<() => void> = [];
  let committed = false;
  const add = (apply: () => void) => {
    if (committed) {
      apply();
    } else {
      pending.push(apply);
    }
  };
  const hook =
    <K extends keyof Hooks>(key: K) =>
    (fn: HookFn<K>) =>
      add(() => (hooks[key] as Array<{ name: string; fn: HookFn<K> }>).push({ name, fn }));

  const ctx = {
    name,
    router: Router(),
    app: core.app,
    logger,
    getAppConfig: core.getAppConfig,
    models: core.models,
    notes: { onEvent: hook('noteEvents') },
    guards: { beforeConversationWrite: hook('writeGuards') },
    spend: { beforeRun: hook('runAdmissions'), afterTransaction: hook('transactionListeners') },
    audit: {
      async record(entry: Omit<RecordAuditEntryInput, 'action' | 'category'> & { action: string }) {
        if (!entry.action.startsWith(`ext.${name}.`)) {
          throw new Error(`An add-on's audit actions start with "ext.${name}."`);
        }
        return core.recordAuditEntry({
          ...entry,
          action: entry.action as ExtensionAuditAction,
          category: 'extension',
        });
      },
      addSink: hook('auditSinks'),
    },
    capabilities: {
      register(capability: string): ExtensionCapability {
        const full: ExtensionCapability = `ext:${name}:${capability}`;
        add(() => registerExtensionCapability(full));
        return full;
      },
    },
    auth: { afterSignIn: hook('signInHandlers') },
  };
  const commit = () => {
    committed = true;
    pending.splice(0).forEach((apply) => apply());
  };
  return { ctx, commit };
}

export type AddonContext = ReturnType<typeof createAddonContext>['ctx'];

/**
 * Loads the add-ons named in `OMICSBASE_ADDONS`, a comma list of module specifiers, each
 * exporting `register(ctx)`. An add-on that fails to load is logged and left out; the server
 * starts without it. `OMICSBASE_ADDONS_DISABLED=1` loads none.
 */
export async function loadAddons(core: AddonCore): Promise<void> {
  if (process.env.OMICSBASE_ADDONS_DISABLED === '1') {
    return;
  }
  const names = (process.env.OMICSBASE_ADDONS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of names) {
    const { ctx, commit } = createAddonContext(name, core);
    try {
      const addon = core.load(name) as { register: (ctx: AddonContext) => unknown };
      await addon.register(ctx);
      core.app.use(`/api/addons/${name}`, core.requireJwtAuth, ctx.router);
    } catch (error) {
      logger.error(`[addons] ${name} could not be loaded; the server starts without it`, error);
      continue;
    }
    commit();
    logger.info(`[addons] Loaded ${name}`);
  }
}
