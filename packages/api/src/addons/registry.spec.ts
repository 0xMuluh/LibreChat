import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import {
  hooks,
  emitNoteEvent,
  notifyTransaction,
  notifyAuditEntry,
  runAfterSignIn,
  refuseConversationWrite,
  refuseConversationWrites,
  hasWriteGuards,
  guardConversationWrite,
  refuseRun,
  admitRun,
} from './registry';

const request = (body: Record<string, unknown> = {}) =>
  ({ user: { id: 'alice' }, body }) as unknown as ServerRequest;

function response() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res as typeof res & Response;
}

/** Lets handlers that were started without waiting run to their end. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
});

afterEach(() => {
  for (const list of Object.values(hooks)) {
    list.length = 0;
  }
  jest.restoreAllMocks();
});

describe('with no add-on', () => {
  test('lets every write and run through and answers nothing', async () => {
    const res = response();
    expect(await refuseConversationWrite(request(), res, 'c1', 'message.edit')).toBe(false);
    expect(await refuseRun(request({ conversationId: 'c1' }), res)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    emitNoteEvent('note.cell.created', {
      conversationId: 'c1',
      userId: 'alice',
      cellId: 'x',
      language: 'r',
    });
    await runAfterSignIn({ user: {}, provider: 'saml', profile: {} });
    await settle();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('write guard', () => {
  test('passes the write to the guard and lets an allowed write through', async () => {
    const fn = jest.fn(() => ({ allowed: true as const }));
    hooks.writeGuards.push({ name: 'signoff', fn });
    const req = request();
    const res = response();

    expect(await refuseConversationWrite(req, res, 'c1', 'note.execute')).toBe(false);
    expect(fn).toHaveBeenCalledWith({
      req,
      userId: 'alice',
      conversationId: 'c1',
      kind: 'note.execute',
    });
    expect(res.status).not.toHaveBeenCalled();
  });

  test('a refusal answers 423 with the reason', async () => {
    hooks.writeGuards.push({
      name: 'signoff',
      fn: async () => ({ allowed: false, reason: 'The note is signed off' }),
    });
    const res = response();

    expect(await refuseConversationWrite(request(), res, 'c1', 'message.delete')).toBe(true);
    expect(res.status).toHaveBeenCalledWith(423);
    expect(res.json).toHaveBeenCalledWith({ error: 'The note is signed off' });
  });

  test('a guard that throws refuses, and is logged under its name', async () => {
    hooks.writeGuards.push({
      name: 'signoff',
      fn: () => {
        throw new Error('database down');
      },
    });
    const res = response();

    expect(await refuseConversationWrite(request(), res, 'c1', 'convo.delete')).toBe(true);
    expect(res.status).toHaveBeenCalledWith(423);
    expect(res.json).toHaveBeenCalledWith({ error: expect.any(String) });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('signoff'),
      expect.any(Error),
    );
  });

  test('a guard that answers no decision refuses', async () => {
    hooks.writeGuards.push({
      name: 'broken',
      fn: (() => undefined) as unknown as (typeof hooks.writeGuards)[number]['fn'],
    });
    const res = response();

    expect(await refuseConversationWrite(request(), res, 'c1', 'convo.fork')).toBe(true);
    expect(res.status).toHaveBeenCalledWith(423);
  });

  test('guards run in registration order and the first refusal wins', async () => {
    const later = jest.fn(() => ({ allowed: false as const, reason: 'second' }));
    hooks.writeGuards.push(
      { name: 'a', fn: () => ({ allowed: true }) },
      { name: 'b', fn: () => ({ allowed: false, reason: 'first' }) },
      { name: 'c', fn: later },
    );
    const res = response();

    await refuseConversationWrite(request(), res, 'c1', 'convo.archive');
    expect(res.json).toHaveBeenCalledWith({ error: 'first' });
    expect(later).not.toHaveBeenCalled();
  });

  test('as middleware, calls next only for an allowed write', async () => {
    hooks.writeGuards.push({
      name: 'signoff',
      fn: ({ conversationId }) =>
        conversationId === 'locked' ? { allowed: false, reason: 'locked' } : { allowed: true },
    });
    const guard = guardConversationWrite('note.revise', (req) => req.params.conversationId);
    const run = async (conversationId: string) => {
      const next = jest.fn();
      const res = response();
      const req = { ...request(), params: { conversationId } } as unknown as ServerRequest;
      guard(req, res, next);
      await settle();
      return { next, res };
    };

    const open = await run('open');
    expect(open.next).toHaveBeenCalledWith();
    const locked = await run('locked');
    expect(locked.next).not.toHaveBeenCalled();
    expect(locked.res.status).toHaveBeenCalledWith(423);
  });

  test('as middleware, goes on without asking when there is no existing conversation', async () => {
    const fn = jest.fn(() => ({ allowed: false as const, reason: 'locked' }));
    hooks.writeGuards.push({ name: 'signoff', fn });
    const guard = guardConversationWrite('message.create', (req) => req.body?.conversationId);

    for (const body of [{}, { conversationId: 'new' }]) {
      const next = jest.fn();
      guard(request(body), response(), next);
      await settle();
      expect(next).toHaveBeenCalledWith();
    }
    expect(fn).not.toHaveBeenCalled();
  });

  test('a bulk write is asked about each conversation and stops at the first refusal', async () => {
    expect(hasWriteGuards()).toBe(false);
    const fn = jest.fn(({ conversationId }: { conversationId: string }) =>
      conversationId === 'locked'
        ? { allowed: false as const, reason: 'locked' }
        : { allowed: true as const },
    );
    hooks.writeGuards.push({ name: 'signoff', fn });
    expect(hasWriteGuards()).toBe(true);
    const res = response();

    expect(await refuseConversationWrites(request(), res, ['a', 'b'], 'convo.delete')).toBe(false);
    expect(
      await refuseConversationWrites(request(), res, ['a', 'locked', 'c'], 'convo.archive'),
    ).toBe(true);
    expect(fn.mock.calls.map(([write]) => write.conversationId)).toEqual(['a', 'b', 'a', 'locked']);
    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ error: 'locked' });
  });
});

describe('spend admission', () => {
  test('as middleware, answers 402 or calls next', async () => {
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: ({ conversationId }) =>
        conversationId === 'over'
          ? { allowed: false, reason: 'Group budget spent' }
          : { allowed: true },
    });
    const run = async (conversationId: string) => {
      const next = jest.fn();
      const res = response();
      admitRun(request({ conversationId }), res, next);
      await settle();
      return { next, res };
    };

    const within = await run('within');
    expect(within.next).toHaveBeenCalledWith();
    const over = await run('over');
    expect(over.next).not.toHaveBeenCalled();
    expect(over.res.status).toHaveBeenCalledWith(402);
    expect(over.res.json).toHaveBeenCalledWith({ error: 'Group budget spent' });
  });

  test('passes the run to the admission and answers 402 with its reason', async () => {
    const fn = jest.fn(() => ({ allowed: false as const, reason: 'Group budget spent' }));
    hooks.runAdmissions.push({ name: 'budgets', fn });
    const req = request({ conversationId: 'c1', model: 'm', endpoint: 'agents' });
    const res = response();

    expect(await refuseRun(req, res)).toBe(true);
    expect(fn).toHaveBeenCalledWith({
      req,
      userId: 'alice',
      conversationId: 'c1',
      model: 'm',
      endpoint: 'agents',
    });
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({ error: 'Group budget spent' });
  });

  test('an admission that throws is logged and skipped', async () => {
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: async () => {
        throw new Error('no budget store');
      },
    });
    const res = response();

    expect(await refuseRun(request(), res)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('budgets'),
      expect.any(Error),
    );
  });
});

describe('listeners', () => {
  test('note events reach every handler, and a failing one does not stop the others', async () => {
    const seen = jest.fn();
    hooks.noteEvents.push(
      {
        name: 'broken',
        fn: () => {
          throw new Error('boom');
        },
      },
      { name: 'audit', fn: seen },
    );
    const payload = {
      conversationId: 'c1',
      userId: 'alice',
      cellId: 'x',
      path: 'a.csv',
      download: true,
    };

    emitNoteEvent('note.artifact.read', payload);
    await settle();

    expect(seen).toHaveBeenCalledWith('note.artifact.read', payload);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('broken'), expect.any(Error));
  });

  test('transactions and audit entries reach their listeners; a rejection is logged', async () => {
    const onTransaction = jest.fn();
    const onEntry = jest.fn(async () => {
      throw new Error('siem down');
    });
    hooks.transactionListeners.push({ name: 'budgets', fn: onTransaction });
    hooks.auditSinks.push({ name: 'siem', fn: onEntry });

    notifyTransaction({ rawAmount: -5 } as never);
    notifyAuditEntry({ action: 'ext.siem.sent' } as never);
    await settle();

    expect(onTransaction).toHaveBeenCalledWith({ rawAmount: -5 });
    expect(onEntry).toHaveBeenCalledWith({ action: 'ext.siem.sent' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('siem'), expect.any(Error));
  });

  test('sign-in handlers are awaited in order; a failing one does not stop sign-in', async () => {
    const order: string[] = [];
    hooks.signInHandlers.push(
      {
        name: 'groups',
        fn: async () => {
          await settle();
          order.push('groups');
        },
      },
      {
        name: 'broken',
        fn: () => {
          throw new Error('idp claim missing');
        },
      },
      { name: 'last', fn: () => order.push('last') },
    );

    await expect(
      runAfterSignIn({ user: { id: 'u' }, provider: 'openid', profile: {} }),
    ).resolves.toBeUndefined();
    expect(order).toEqual(['groups', 'last']);
  });
});
