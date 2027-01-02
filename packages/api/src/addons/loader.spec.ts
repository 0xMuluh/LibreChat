import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { logger, isValidCapability } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { AddonContext, AddonCore } from './loader';
import type { ServerRequest } from '~/types/http';
import { hooks, refuseRun, checkConversationWrite, setMissingRequiredAddons } from './registry';
import { loadAddons, listAddonClients } from './loader';

const env = { ...process.env };

/** Lets through only requests that carry a token, as the core's JWT auth does. */
const requireJwtAuth: RequestHandler = (req, res, next) => {
  if (req.headers.authorization) {
    next();
  } else {
    res.sendStatus(401);
  }
};

function core(addons: Record<string, unknown>, overrides: Partial<AddonCore> = {}) {
  const app = express();
  jest.spyOn(app, 'use');
  return {
    app,
    getAppConfig: jest.fn(),
    models: {},
    mongoose: {},
    recordAuditEntry: jest.fn(async () => null),
    purgeAuditLogEntries: jest.fn(async () => ({ deletedCount: 3 })),
    requireJwtAuth,
    readArtifact: jest.fn(),
    holdConversationRetention: jest.fn(),
    getMultiplier: jest.fn(() => 2),
    getCacheMultiplier: jest.fn(() => 1),
    bulkInsertTransactions: jest.fn(),
    updateBalance: jest.fn(async () => ({})),
    invalidatePrincipalMemberships: jest.fn(),
    load: jest.fn((name: string) => {
      if (!(name in addons)) {
        throw new Error(`Cannot find module '${name}'`);
      }
      return addons[name];
    }),
    ...overrides,
  } as AddonCore & {
    load: jest.Mock;
    recordAuditEntry: jest.Mock;
    purgeAuditLogEntries: jest.Mock;
  };
}

beforeEach(() => {
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
  jest.spyOn(logger, 'info').mockImplementation(() => logger);
});

afterEach(() => {
  process.env = { ...env };
  for (const list of Object.values(hooks)) {
    list.length = 0;
  }
  jest.restoreAllMocks();
});

test('without OMICSBASE_ADDONS nothing is loaded, mounted or logged', async () => {
  delete process.env.OMICSBASE_ADDONS;
  const server = core({});

  await loadAddons(server);

  expect(server.load).not.toHaveBeenCalled();
  expect(server.app.use).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
  expect(Object.values(hooks).every((list) => list.length === 0)).toBe(true);
});

test('OMICSBASE_ADDONS_DISABLED=1 loads none', async () => {
  process.env.OMICSBASE_ADDONS = 'signoff';
  process.env.OMICSBASE_ADDONS_DISABLED = '1';
  const register = jest.fn();
  const server = core({ signoff: { register } });

  await loadAddons(server);

  expect(server.load).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
});

test('awaits register(ctx) and mounts its router at /api/addons/<name> behind JWT', async () => {
  process.env.OMICSBASE_ADDONS = ' signoff , ';
  const guard = jest.fn(() => ({ allowed: true as const }));
  const server = core({
    signoff: {
      register: async (ctx: AddonContext) => {
        await new Promise((resolve) => setImmediate(resolve));
        ctx.router.get('/status', (_req, res) => {
          res.json({ name: ctx.name });
        });
        ctx.guards.beforeConversationWrite(guard);
      },
    },
  });

  await loadAddons(server);

  expect(server.load).toHaveBeenCalledWith('signoff');
  expect(hooks.writeGuards).toEqual([{ name: 'signoff', fn: guard }]);
  await request(server.app).get('/api/addons/signoff/status').expect(401);
  await request(server.app)
    .get('/api/addons/signoff/status')
    .set('Authorization', 'Bearer t')
    .expect(200, { name: 'signoff' });
});

test("ctx.notes and ctx.reports take the add-on's handlers", async () => {
  process.env.OMICSBASE_ADDONS = 'groups';
  const onEvent = jest.fn();
  const describeCaller = jest.fn();
  const onReportEvent = jest.fn();
  const server = core({
    groups: {
      register: (ctx: AddonContext) => {
        ctx.notes.onEvent(onEvent);
        ctx.notes.describeCaller(describeCaller);
        ctx.reports.onEvent(onReportEvent);
      },
    },
  });

  await loadAddons(server);

  expect(hooks.noteEvents).toEqual([{ name: 'groups', fn: onEvent }]);
  expect(hooks.callerDescribers).toEqual([{ name: 'groups', fn: describeCaller }]);
  expect(hooks.reportEvents).toEqual([{ name: 'groups', fn: onReportEvent }]);
});

test('a browser module is served to signed-in users and listed with its capabilities', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'addon-client-'));
  const file = path.join(dir, 'client.mjs');
  writeFileSync(file, 'export function register() {}\n');
  process.env.OMICSBASE_ADDONS = 'signoff,plain,broken';
  const server = core({
    signoff: {
      register: (ctx: AddonContext) => {
        ctx.capabilities.register('reviewer');
        ctx.client(file);
      },
    },
    plain: { register: jest.fn() },
    broken: {
      register: (ctx: AddonContext) => {
        ctx.client(file);
        throw new Error('bad config');
      },
    },
  });

  await loadAddons(server);

  expect(listAddonClients()).toEqual([
    { name: 'signoff', file, capabilities: ['ext:signoff:reviewer'] },
  ]);
  await request(server.app).get('/api/addons/signoff/client.js').expect(401);
  const res = await request(server.app)
    .get('/api/addons/signoff/client.js')
    .set('Authorization', 'Bearer t')
    .expect(200);
  expect(res.headers['content-type']).toMatch(/^text\/javascript/);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.text).toBe('export function register() {}\n');
  await request(server.app)
    .get('/api/addons/broken/client.js')
    .set('Authorization', 'Bearer t')
    .expect(404);

  delete process.env.OMICSBASE_ADDONS;
  await loadAddons(core({}));
  expect(listAddonClients()).toEqual([]);
});

test('a browser module must be an absolute path to a .js or .mjs file', async () => {
  process.env.OMICSBASE_ADDONS = 'relative';
  const server = core({
    relative: { register: (ctx: AddonContext) => ctx.client('client.mjs') },
  });

  await loadAddons(server);

  expect(listAddonClients()).toEqual([]);
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringContaining('relative'),
    expect.objectContaining({
      message: "An add-on's browser module is an absolute path to a .js or .mjs file",
    }),
  );
});

test('a failing add-on does not stop startup, and what it registered is dropped', async () => {
  process.env.OMICSBASE_ADDONS = 'missing,throws,no-register,works';
  const works = jest.fn();
  const server = core({
    throws: {
      register: (ctx: AddonContext) => {
        ctx.guards.beforeConversationWrite(() => ({ allowed: false, reason: 'x' }));
        ctx.capabilities.register('review');
        throw new Error('bad config');
      },
    },
    'no-register': {},
    works: { register: works },
  });

  await expect(loadAddons(server)).resolves.toBeUndefined();

  expect(works).toHaveBeenCalledTimes(1);
  expect(hooks.writeGuards).toHaveLength(0);
  expect(isValidCapability('ext:throws:review')).toBe(false);
  for (const name of ['missing', 'throws', 'no-register']) {
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(name), expect.any(Error));
  }
  expect(server.app.use).toHaveBeenCalledTimes(1);
  expect(server.app.use).toHaveBeenCalledWith(
    '/api/addons/works',
    requireJwtAuth,
    expect.any(Function),
  );
});

test('the name is the exported name, else the last path segment without extension', async () => {
  process.env.OMICSBASE_ADDONS = '@omicsbase/enterprise-librechat,/opt/addons/signoff.js';
  const names: string[] = [];
  const register = (ctx: AddonContext) => void names.push(ctx.name);
  const server = core({
    '@omicsbase/enterprise-librechat': { name: 'enterprise', register },
    '/opt/addons/signoff.js': { register },
  });

  await loadAddons(server);

  expect(names).toEqual(['enterprise', 'signoff']);
  expect(server.app.use).toHaveBeenCalledWith(
    '/api/addons/enterprise',
    requireJwtAuth,
    expect.any(Function),
  );
  expect(server.app.use).toHaveBeenCalledWith(
    '/api/addons/signoff',
    requireJwtAuth,
    expect.any(Function),
  );
});

test('an add-on with an invalid name is not loaded', async () => {
  process.env.OMICSBASE_ADDONS = 'Sign_Off,exported';
  const register = jest.fn();
  const server = core({ Sign_Off: { register }, exported: { name: 'x'.repeat(33), register } });

  await loadAddons(server);

  expect(register).not.toHaveBeenCalled();
  expect(server.app.use).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalledTimes(2);
});

test('a second add-on with the same name is not loaded and an error is logged', async () => {
  process.env.OMICSBASE_ADDONS = 'signoff,./other/signoff.js';
  const first = jest.fn((ctx: AddonContext) => {
    ctx.guards.beforeConversationWrite(() => ({ allowed: true }));
  });
  const second = jest.fn();
  const server = core({ signoff: { register: first }, './other/signoff.js': { register: second } });

  await loadAddons(server);

  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  expect(hooks.writeGuards).toHaveLength(1);
  expect(server.app.use).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringContaining('./other/signoff.js'),
    expect.objectContaining({ message: expect.stringContaining('already loaded') }),
  );
});

test('the context registers every hook kind under the add-on name', async () => {
  process.env.OMICSBASE_ADDONS = 'enterprise';
  const fn = jest.fn();
  let capability = '';
  const server = core({
    enterprise: {
      register: (ctx: AddonContext) => {
        ctx.notes.onEvent(fn);
        ctx.spend.beforeRun(fn);
        ctx.spend.onAdmitted(fn);
        ctx.spend.afterTransaction(fn);
        ctx.audit.addSink(fn);
        ctx.auth.afterSignIn(fn);
        capability = ctx.capabilities.register('signoff');
        expect(isValidCapability(capability)).toBe(false);
        expect(ctx.notes.readArtifact).toBe(server.readArtifact);
        expect(ctx.models).toBe(server.models);
        expect(ctx.mongoose).toBe(server.mongoose);
        expect(ctx.getAppConfig).toBe(server.getAppConfig);
        expect(ctx.app).toBe(server.app);
        expect(ctx.logger).toBe(logger);
      },
    },
  });

  await loadAddons(server);

  const entry = [{ name: 'enterprise', fn }];
  expect(hooks.noteEvents).toEqual(entry);
  expect(hooks.runAdmissions).toEqual(entry);
  expect(hooks.runAdmitted).toEqual(entry);
  expect(hooks.transactionListeners).toEqual(entry);
  expect(hooks.auditSinks).toEqual(entry);
  expect(hooks.signInHandlers).toEqual(entry);
  expect(capability).toBe('ext:enterprise:signoff');
  expect(isValidCapability('ext:enterprise:signoff')).toBe(true);
});

test("audit.record writes only the add-on's own actions, in the extension category", async () => {
  process.env.OMICSBASE_ADDONS = 'signoff';
  let ctx: AddonContext | undefined;
  const server = core({ signoff: { register: (c: AddonContext) => void (ctx = c) } });
  await loadAddons(server);
  const entry = {
    actor: { type: 'user' as const, id: 'alice', name: 'Alice' },
    target: { type: 'conversation', id: 'c1' },
  };

  await ctx!.audit.record({ ...entry, action: 'ext.signoff.signed' });
  await expect(ctx!.audit.record({ ...entry, action: 'ext.other.signed' })).rejects.toThrow(
    'ext.signoff.',
  );
  await expect(ctx!.audit.record({ ...entry, action: 'grant.assigned' })).rejects.toThrow();

  expect(server.recordAuditEntry).toHaveBeenCalledTimes(1);
  expect(server.recordAuditEntry).toHaveBeenCalledWith({
    ...entry,
    action: 'ext.signoff.signed',
    category: 'extension',
  });
});

test('audit.purge confirms a platform purge and returns the number removed', async () => {
  process.env.OMICSBASE_ADDONS = 'retention';
  let ctx: AddonContext | undefined;
  const server = core({ retention: { register: (c: AddonContext) => void (ctx = c) } });
  await loadAddons(server);
  const before = new Date('2026-01-01T00:00:00Z');

  await expect(ctx!.audit.purge({ before })).resolves.toBe(3);

  expect(server.purgeAuditLogEntries).toHaveBeenCalledWith(undefined, { before, confirm: true });
});

/** A mongoose-style query whose `select(...).lean()` resolves `doc`. */
const found = (doc: unknown) => ({ select: () => ({ lean: async () => doc }) });

test('notes.holdRetention holds as is and releases with the owner config', async () => {
  process.env.OMICSBASE_ADDONS = 'signoff';
  let ctx: AddonContext | undefined;
  const interfaceConfig = { retentionMode: 'all' };
  const Conversation = { findOne: jest.fn(() => found({ user: 'u1', tenantId: 't1' })) };
  const User = { findById: jest.fn(() => found({ role: 'USER' })) };
  const server = core(
    { signoff: { register: (c: AddonContext) => void (ctx = c) } },
    {
      models: { Conversation, User } as unknown as AddonCore['models'],
      getAppConfig: jest.fn(async () => ({ interfaceConfig }) as never),
    },
  );
  await loadAddons(server);

  await ctx!.notes.holdRetention('c1', true);
  expect(server.holdConversationRetention).toHaveBeenLastCalledWith('c1', true);
  expect(Conversation.findOne).not.toHaveBeenCalled();

  await ctx!.notes.holdRetention('c1', false);
  expect(Conversation.findOne).toHaveBeenCalledWith({ conversationId: 'c1' });
  expect(User.findById).toHaveBeenCalledWith('u1');
  expect(server.getAppConfig).toHaveBeenCalledWith(
    expect.objectContaining({ userId: 'u1', role: 'USER', tenantId: 't1' }),
  );
  expect(server.holdConversationRetention).toHaveBeenLastCalledWith('c1', false, interfaceConfig);
});

test('spend.recordUsage prices, writes and debits with the methods of the core', async () => {
  process.env.OMICSBASE_ADDONS = 'budgets';
  let ctx: AddonContext | undefined;
  const User = {
    findById: jest.fn(() => found({ role: 'USER', tenantId: 't1', idOnTheSource: 'ext-1' })),
  };
  const server = core(
    { budgets: { register: (c: AddonContext) => void (ctx = c) } },
    {
      models: { User } as unknown as AddonCore['models'],
      getAppConfig: jest.fn(async () => ({ balance: { enabled: true } }) as never),
    },
  );
  await loadAddons(server);

  await ctx!.spend.recordUsage({
    userId: 'u1',
    conversationId: 'c1',
    model: 'gpt-5.6',
    endpoint: 'openAI',
    usage: { input: 10, write: 0, read: 5, output: 3 },
    context: 'reports',
  });

  expect(User.findById).toHaveBeenCalledWith('u1');
  expect(server.getAppConfig).toHaveBeenCalledWith({
    userId: 'u1',
    role: 'USER',
    tenantId: 't1',
    idOnTheSource: 'ext-1',
  });
  expect(server.bulkInsertTransactions).toHaveBeenCalledWith([
    expect.objectContaining({ user: 'u1', tokenType: 'prompt', tokenValue: -25 }),
    expect.objectContaining({ user: 'u1', tokenType: 'completion', tokenValue: -6 }),
  ]);
  expect(server.updateBalance).toHaveBeenCalledWith({
    user: 'u1',
    incrementValue: -31,
    balanceConfig: expect.objectContaining({ enabled: true }),
  });
});

test('groups.membersChanged drops the cached groups of the members', async () => {
  process.env.OMICSBASE_ADDONS = 'scim';
  let ctx: AddonContext | undefined;
  const server = core({ scim: { register: (c: AddonContext) => void (ctx = c) } });
  await loadAddons(server);

  await ctx!.groups.membersChanged(['m1', 'm2']);

  expect(server.invalidatePrincipalMemberships).toHaveBeenCalledWith(['m1', 'm2']);
});

describe('OMICSBASE_ADDONS_REQUIRED', () => {
  const ask = async () => {
    const res = { status: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    const req = { user: { id: 'u1' }, body: { conversationId: 'c1' } } as unknown as ServerRequest;
    const run = await refuseRun(req, res as unknown as Response);
    const write = await checkConversationWrite({
      userId: 'u1',
      conversationId: 'c1',
      kind: 'message.create',
    });
    return { run, write, res };
  };

  afterEach(() => setMissingRequiredAddons([]));

  test('a required add-on whose module is missing refuses every run and write, audited once', async () => {
    process.env.OMICSBASE_ADDONS = '/opt/addons/budgets';
    process.env.OMICSBASE_ADDONS_REQUIRED = 'budgets';
    const server = core({});

    await loadAddons(server);
    const { run, write, res } = await ask();

    expect(run).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({
      error: expect.stringContaining('could not be checked'),
    });
    expect(write).toEqual(expect.stringContaining('could not be checked'));
    expect(server.recordAuditEntry).toHaveBeenCalledTimes(1);
    expect(server.recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'addon.failed',
        target: { type: 'addon', id: 'budgets' },
        metadata: expect.objectContaining({ addon: 'budgets', hook: 'load', error: 'Error' }),
      }),
    );
  });

  test('a required add-on that throws in register refuses runs, audited with its error class', async () => {
    process.env.OMICSBASE_ADDONS = 'signoff,budgets';
    process.env.OMICSBASE_ADDONS_REQUIRED = 'signoff, budgets';
    const server = core({
      signoff: { register: () => undefined },
      budgets: {
        register: () => {
          throw new TypeError('policy store missing');
        },
      },
    });

    await loadAddons(server);
    const { run, write } = await ask();

    expect(run).toBe(true);
    expect(write).not.toBeNull();
    expect(server.recordAuditEntry).toHaveBeenCalledTimes(1);
    expect(server.recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ addon: 'budgets', error: 'TypeError' }),
      }),
    );
  });

  test('a required add-on that is not listed in OMICSBASE_ADDONS counts as not loaded', async () => {
    process.env.OMICSBASE_ADDONS_REQUIRED = 'audit';
    const server = core({});

    await loadAddons(server);

    expect((await ask()).run).toBe(true);
    expect(server.recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ error: 'not loaded' }) }),
    );
  });

  test('unset, a failed add-on leaves runs and writes as before', async () => {
    process.env.OMICSBASE_ADDONS = '/opt/addons/budgets';
    delete process.env.OMICSBASE_ADDONS_REQUIRED;
    const server = core({});

    await loadAddons(server);
    const { run, write, res } = await ask();

    expect(run).toBe(false);
    expect(write).toBeNull();
    expect(res.status).not.toHaveBeenCalled();
    expect(server.recordAuditEntry).not.toHaveBeenCalled();
  });

  test('when every required add-on loads, nothing is refused', async () => {
    process.env.OMICSBASE_ADDONS = 'budgets';
    process.env.OMICSBASE_ADDONS_REQUIRED = 'budgets';
    const server = core({ budgets: { register: () => undefined } });

    await loadAddons(server);

    expect((await ask()).run).toBe(false);
    expect(server.recordAuditEntry).not.toHaveBeenCalled();
  });

  test('OMICSBASE_ADDONS_DISABLED=1 requires nothing, and says so in the log and audit log', async () => {
    process.env.OMICSBASE_ADDONS_DISABLED = '1';
    process.env.OMICSBASE_ADDONS_REQUIRED = 'signoff,budgets';
    const server = core({});

    await loadAddons(server);

    expect((await ask()).run).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('signoff,budgets'));
    expect(server.recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'addon.failed',
        metadata: expect.objectContaining({ error: 'disabled', refused: 'nothing' }),
      }),
    );
  });
});
