import path from 'node:path';
import { Router } from 'express';
import { logger, enableRetentionHolds, registerExtensionCapability } from '@librechat/data-schemas';
import type {
  AllMethods,
  AuditLogMethods,
  ExtensionAuditAction,
  ExtensionCapability,
  RecordAuditEntryInput,
  RetentionHoldMethods,
} from '@librechat/data-schemas';
import type { Express, RequestHandler } from 'express';
import type { UsageCore, UsageEntry } from './usage';
import type { NoteService } from '~/notes/service';
import { hooks, setAddonAuditRecorder, setMissingRequiredAddons } from './registry';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { recordUsage } from './usage';

/** What the server hands to the loader. */
export interface AddonCore extends UsageCore {
  app: Express;
  mongoose: typeof import('mongoose');
  recordAuditEntry: (input: RecordAuditEntryInput) => Promise<unknown>;
  purgeAuditLogEntries: AuditLogMethods['purgeAuditLogEntries'];
  requireJwtAuth: RequestHandler;
  readArtifact: NoteService['readArtifact'];
  holdConversationRetention: RetentionHoldMethods['holdConversationRetention'];
  invalidatePrincipalMemberships: AllMethods['invalidatePrincipalMemberships'];
  /** Resolves an add-on's specifier; the server passes its own `require`. */
  load: (specifier: string) => unknown;
}

/**
 * Holds or releases a conversation's retention. A release passes the owner's `interfaceConfig`,
 * by which the core gives the conversation and its messages their deadlines back.
 */
async function holdRetention(core: AddonCore, conversationId: string, held: boolean) {
  if (held) {
    return core.holdConversationRetention(conversationId, true);
  }
  const conversation = await core.models.Conversation.findOne({ conversationId })
    .select('user tenantId')
    .lean<{ user: string; tenantId?: string } | null>();
  if (!conversation) {
    return core.holdConversationRetention(conversationId, false);
  }
  const owner = await core.models.User.findById(conversation.user)
    .select('role tenantId')
    .lean<{ role?: string; tenantId?: string } | null>();
  const config = await core.getAppConfig(
    getAppConfigOptionsFromUser({ ...owner, id: conversation.user }, conversation.tenantId),
  );
  return core.holdConversationRetention(conversationId, false, config?.interfaceConfig);
}

type Hooks = typeof hooks;
type HookFn<K extends keyof Hooks> = Hooks[K][number]['fn'];
type Register<K extends keyof Hooks> = (fn: HookFn<K>) => void;

/** The `ctx` an add-on's `register(ctx)` receives (docs: the hook contract, section 2). */
export interface AddonContext {
  name: string;
  router: Router;
  app: Express;
  logger: typeof logger;
  getAppConfig: AddonCore['getAppConfig'];
  models: AddonCore['models'];
  mongoose: AddonCore['mongoose'];
  notes: {
    onEvent: Register<'noteEvents'>;
    describeCaller: Register<'callerDescribers'>;
    readArtifact: AddonCore['readArtifact'];
    holdRetention: (conversationId: string, held: boolean) => Promise<unknown>;
  };
  reports: { onEvent: Register<'reportEvents'> };
  guards: { beforeConversationWrite: Register<'writeGuards'> };
  spend: {
    beforeRun: Register<'runAdmissions'>;
    onAdmitted: Register<'runAdmitted'>;
    afterTransaction: Register<'transactionListeners'>;
    recordUsage: (entry: UsageEntry) => Promise<void>;
  };
  groups: { membersChanged: (memberIds: string[]) => Promise<void> };
  audit: {
    record(
      entry: Omit<RecordAuditEntryInput, 'action' | 'category'> & { action: string },
    ): Promise<unknown>;
    addSink: Register<'auditSinks'>;
    purge(options: { before: Date }): Promise<number>;
  };
  capabilities: { register(capability: string): ExtensionCapability };
  auth: { afterSignIn: Register<'signInHandlers'> };
  /** Names the add-on's browser module: an absolute path to one ES module file. */
  client(file: string): void;
}

/** A loaded add-on with a browser module, and the capabilities it registered. */
export interface AddonClient {
  name: string;
  file: string;
  capabilities: ExtensionCapability[];
}

const addonClients: AddonClient[] = [];

/** The loaded add-ons that have a browser module, in load order. */
export function listAddonClients(): readonly AddonClient[] {
  return addonClients;
}

/**
 * The `ctx` an add-on's `register(ctx)` receives. What it registers takes effect only once
 * `register` has finished, so an add-on that fails to load leaves nothing behind.
 */
export function createAddonContext(
  name: string,
  core: AddonCore,
): { ctx: AddonContext; commit: () => void; client: () => AddonClient | undefined } {
  const pending: Array<() => void> = [];
  const capabilities: ExtensionCapability[] = [];
  let clientFile: string | undefined;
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

  const ctx: AddonContext = {
    name,
    router: Router(),
    app: core.app,
    logger,
    getAppConfig: core.getAppConfig,
    models: core.models,
    mongoose: core.mongoose,
    notes: {
      onEvent: hook('noteEvents'),
      describeCaller: hook('callerDescribers'),
      readArtifact: core.readArtifact,
      holdRetention: (conversationId: string, held: boolean) =>
        holdRetention(core, conversationId, held),
    },
    reports: { onEvent: hook('reportEvents') },
    guards: { beforeConversationWrite: hook('writeGuards') },
    spend: {
      beforeRun: hook('runAdmissions'),
      onAdmitted: hook('runAdmitted'),
      afterTransaction: hook('transactionListeners'),
      recordUsage: (entry: UsageEntry) => recordUsage(core, entry),
    },
    groups: {
      /** Drops the cached groups of members whose groups the add-on changed itself. */
      membersChanged: (memberIds: string[]) => core.invalidatePrincipalMemberships(memberIds),
    },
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
      /** Removes platform audit entries older than `before`; the chain stays verifiable. */
      async purge({ before }: { before: Date }): Promise<number> {
        return (await core.purgeAuditLogEntries(undefined, { before, confirm: true })).deletedCount;
      },
    },
    capabilities: {
      register(capability: string): ExtensionCapability {
        const full: ExtensionCapability = `ext:${name}:${capability}`;
        add(() => registerExtensionCapability(full));
        capabilities.push(full);
        return full;
      },
    },
    auth: { afterSignIn: hook('signInHandlers') },
    client(file: string) {
      if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.m?js$/.test(file)) {
        throw new Error(`An add-on's browser module is an absolute path to a .js or .mjs file`);
      }
      clientFile = file;
    },
  };
  const commit = () => {
    committed = true;
    pending.splice(0).forEach((apply) => apply());
  };
  const client = () => (clientFile ? { name, file: clientFile, capabilities } : undefined);
  return { ctx, commit, client };
}

/** Serves an add-on's browser module to signed-in users; it is read again on every request. */
function serveClient(core: AddonCore, client: AddonClient) {
  core.app.get(`/api/addons/${client.name}/client.js`, core.requireJwtAuth, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('text/javascript');
    res.sendFile(client.file, (error) => {
      if (error && !res.headersSent) {
        logger.error(`[addons] The browser module of ${client.name} could not be sent`, error);
        res.sendStatus(404);
      }
    });
  });
}

type Addon = { name?: unknown; register: (ctx: AddonContext) => unknown };

const ADDON_NAME = /^[a-z0-9-]{1,32}$/;

/** The add-on's exported `name`, else the last path segment of its specifier without extension. */
function addonName(specifier: string, addon: Addon): string {
  const name =
    typeof addon.name === 'string' ? addon.name : path.basename(specifier, path.extname(specifier));
  if (!ADDON_NAME.test(name)) {
    throw new Error(
      `"${name}" is not a valid add-on name (lowercase letters, digits and hyphens, at most 32)`,
    );
  }
  return name;
}

/**
 * Loads the add-ons named in `OMICSBASE_ADDONS`, a comma list of module specifiers, each
 * exporting `register(ctx)`. An add-on that fails to load, or whose name is already taken, is
 * logged and left out; the server starts without it, unless `OMICSBASE_ADDONS_REQUIRED` names
 * it ({@link requireAddons}). `OMICSBASE_ADDONS_DISABLED=1` loads none and requires none.
 * A loaded add-on's admission or write guard that fails is recorded through `recordAuditEntry`.
 */
export async function loadAddons(core: AddonCore): Promise<void> {
  addonClients.length = 0;
  setMissingRequiredAddons([]);
  if (process.env.OMICSBASE_ADDONS_DISABLED === '1') {
    await warnRequiredDisabled(core);
    return;
  }
  setAddonAuditRecorder(core.recordAuditEntry);
  const loaded = new Set<string>();
  /** The error class of each add-on that failed, by name, or by its specifier's last segment. */
  const failed = new Map<string, string>();
  for (const specifier of list(process.env.OMICSBASE_ADDONS)) {
    let name = path.basename(specifier, path.extname(specifier));
    try {
      const addon = core.load(specifier) as Addon;
      name = addonName(specifier, addon);
      if (loaded.has(name)) {
        throw new Error(`an add-on named ${name} is already loaded`);
      }
      const { ctx, commit, client } = createAddonContext(name, core);
      await addon.register(ctx);
      const browser = client();
      if (browser) {
        serveClient(core, browser);
      }
      core.app.use(`/api/addons/${name}`, core.requireJwtAuth, ctx.router);
      loaded.add(name);
      commit();
      if (browser) {
        addonClients.push(browser);
      }
      enableRetentionHolds();
      logger.info(`[addons] Loaded ${name}`);
    } catch (error) {
      if (!loaded.has(name)) {
        failed.set(name, error instanceof Error ? error.name : 'thrown');
      }
      logger.error(
        `[addons] ${specifier} could not be loaded; the server starts without it`,
        error,
      );
    }
  }
  await requireAddons(core, loaded, failed);
}

/**
 * `OMICSBASE_ADDONS_DISABLED=1` turns add-ons off on purpose and requires none, so runs and
 * writes go through without the required ones. That is said loudly, in the log and audit log.
 */
async function warnRequiredDisabled(core: AddonCore): Promise<void> {
  const required = list(process.env.OMICSBASE_ADDONS_REQUIRED);
  if (required.length === 0) {
    return;
  }
  const names = required.join(',');
  logger.error(
    `[addons] OMICSBASE_ADDONS_DISABLED=1 turns off the required add-ons ${names}; runs and writes go on without them`,
  );
  try {
    await core.recordAuditEntry({
      action: 'addon.failed',
      outcome: 'failure',
      severity: 'critical',
      actor: { type: 'system', name: 'add-on loader' },
      target: { type: 'addon', id: names },
      metadata: { addon: names, hook: 'load', refused: 'nothing', error: 'disabled' },
    });
  } catch (error) {
    logger.error('[addons] The disabled required add-ons could not be audited', error);
  }
}

/** A comma list, trimmed, without empty entries. */
function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * `OMICSBASE_ADDONS_REQUIRED` names add-ons an install must not run without. Each one that is not
 * loaded, because it failed to load or register or is not in `OMICSBASE_ADDONS`, is logged and
 * audited once, and every run, conversation write and upload is refused until a start where all
 * load. Unset, nothing is required.
 */
async function requireAddons(
  core: AddonCore,
  loaded: ReadonlySet<string>,
  failed: ReadonlyMap<string, string>,
): Promise<void> {
  const missing = list(process.env.OMICSBASE_ADDONS_REQUIRED).filter((name) => !loaded.has(name));
  if (missing.length === 0) {
    return;
  }
  setMissingRequiredAddons(missing);
  for (const name of missing) {
    logger.error(`[addons] ${name} is required and not loaded; every run and write is refused`);
    try {
      await core.recordAuditEntry({
        action: 'addon.failed',
        outcome: 'failure',
        severity: 'critical',
        actor: { type: 'system', name: 'add-on loader' },
        target: { type: 'addon', id: name },
        metadata: {
          addon: name,
          hook: 'load',
          refused: 'every run and write',
          error: failed.get(name) ?? 'not loaded',
        },
      });
    } catch (error) {
      logger.error(`[addons] The missing required add-on ${name} could not be audited`, error);
    }
  }
}
