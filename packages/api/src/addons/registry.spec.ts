import { logger } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { AddonDecision } from './registry';
import {
  hooks,
  emitNoteEvent,
  emitReportEvent,
  describeNoteCaller,
  notifyTransaction,
  notifyAuditEntry,
  runAfterSignIn,
  checkConversationWrite,
  refuseConversationWrite,
  refuseConversationDelete,
  guardConversationWrite,
  guardBulkConversationWrite,
  guardNewWrite,
  refuseRun,
  setAddonAuditRecorder,
  ADDON_DECISION_DEADLINE_MS,
} from './registry';
import { withAddonRunStart, withAddonRunTrigger } from './trigger';
import { asTurn } from '~/agents/chat/turn.helper';

const request = (body: Record<string, unknown> = {}) =>
  ({ user: { id: 'alice' }, body }) as unknown as ServerRequest & Request;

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
  setAddonAuditRecorder(undefined);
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

  test("the agent's own cell writes are asked without a request and get the reason", async () => {
    const fn = jest.fn(() => ({ allowed: false as const, reason: 'The note is signed off' }));
    hooks.writeGuards.push({ name: 'signoff', fn });
    const write = { userId: 'alice', conversationId: 'c1', kind: 'note.revise' as const };

    expect(await checkConversationWrite(write)).toBe('The note is signed off');
    expect(fn).toHaveBeenCalledWith(write);
    hooks.writeGuards.length = 0;
    expect(await checkConversationWrite(write)).toBeNull();
  });

  test('a write inside a run a schedule started is asked with its trigger', async () => {
    const fn = jest.fn(() => ({ allowed: true as const }));
    hooks.writeGuards.push({ name: 'signoff', fn });
    const trigger = {
      mode: 'fire' as const,
      source: { type: 'schedule', id: 'sched_1' },
      event: { type: 'schedule.fired', id: 'evt_1' },
    };
    const write = { userId: 'alice', conversationId: 'c1', kind: 'note.revise' as const };

    await withAddonRunTrigger(trigger, () => checkConversationWrite(write));
    expect(fn).toHaveBeenCalledWith({ ...write, trigger });
  });

  test("a trigger's own request is asked with its trigger", async () => {
    const fn = jest.fn(() => ({ allowed: false as const, reason: 'In review' }));
    hooks.writeGuards.push({ name: 'signoff', fn });
    const source = { type: 'schedule', id: 's1' };
    const event = { id: 'evt_1', type: 'schedule.occurrence', occurredAt: 1, source };
    const body = { clientRequestId: 'd1', agentTrigger: { version: 1, event } };
    const req = Object.assign(request(body), asTurn({ triggered: true }));

    expect(await refuseConversationWrite(req, response(), 'c1', 'message.create')).toBe(true);
    expect(fn).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: expect.objectContaining({ source, deliveryId: 'd1' }) }),
    );
  });

  test('a guard that throws refuses, and is logged and audited under its name', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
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
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'addon.failed',
        outcome: 'denied',
        target: { type: 'note', id: 'c1' },
        metadata: expect.objectContaining({
          addon: 'signoff',
          hook: 'write guard',
          refused: 'convo.delete',
          error: 'Error',
        }),
      }),
    );
  });

  test('a guard that answers no decision refuses, and is logged and audited', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    hooks.writeGuards.push({
      name: 'broken',
      fn: (() => undefined) as unknown as (typeof hooks.writeGuards)[number]['fn'],
    });
    const res = response();

    expect(await refuseConversationWrite(request(), res, 'c1', 'convo.fork')).toBe(true);
    expect(res.status).toHaveBeenCalledWith(423);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('broken'));
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ hook: 'write guard', error: 'no decision' }),
      }),
    );
  });

  test('a refusal without a reason is a refusal, not a failure', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    hooks.writeGuards.push({
      name: 'signoff',
      fn: () => ({ allowed: false }) as unknown as AddonDecision,
    });
    const res = response();

    expect(await refuseConversationWrite(request(), res, 'c1', 'message.edit')).toBe(true);
    expect(res.json).toHaveBeenCalledWith({ error: 'This conversation cannot be changed' });
    expect(audit).not.toHaveBeenCalled();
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
    const guard = guardConversationWrite(
      'note.revise',
      (req) => (req.params as { conversationId?: string }).conversationId,
    );
    const run = async (conversationId: string) => {
      const next = jest.fn();
      const res = response();
      const req = { ...request(), params: { conversationId } } as unknown as ServerRequest &
        Request;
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

  test('as middleware, asks only about a conversation the requester owns', async () => {
    const fn = jest.fn(() => ({ allowed: false as const, reason: 'signed off' }));
    const owns = jest.fn(
      async (_req: ServerRequest, conversationId: string) => conversationId === 'mine',
    );
    const guard = guardConversationWrite('convo.fork', (req) => req.body?.conversationId, owns);
    const run = async (conversationId: string) => {
      const next = jest.fn();
      const res = response();
      guard(request({ conversationId }), res, next);
      await settle();
      return { next, res };
    };

    expect((await run('mine')).next).toHaveBeenCalledWith();
    expect(owns).not.toHaveBeenCalled();
    hooks.writeGuards.push({ name: 'signoff', fn });
    const foreign = await run('theirs');
    const mine = await run('mine');

    expect(foreign.next).toHaveBeenCalledWith();
    expect(foreign.res.status).not.toHaveBeenCalled();
    expect(mine.next).not.toHaveBeenCalled();
    expect(mine.res.status).toHaveBeenCalledWith(423);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'mine' }));
  });

  test('a bulk write lists nothing without a guard', async () => {
    const list = jest.fn(async () => ['a']);
    const next = jest.fn();

    expect(await refuseConversationDelete(request(), response(), list)).toBe(false);
    guardBulkConversationWrite('convo.archive', list)(request(), response(), next);
    await settle();

    expect(list).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  test('a delete asks about each conversation and its note until a refusal', async () => {
    const fn = jest.fn(({ conversationId, kind }: { conversationId: string; kind: string }) =>
      conversationId === 'locked' && kind === 'note.delete'
        ? { allowed: false as const, reason: 'locked' }
        : { allowed: true as const },
    );
    hooks.writeGuards.push({ name: 'signoff', fn });
    const res = response();

    expect(await refuseConversationDelete(request(), res, async () => ['a', 'locked', 'c'])).toBe(
      true,
    );
    expect(fn.mock.calls.map(([write]) => [write.kind, write.conversationId])).toEqual([
      ['convo.delete', 'a'],
      ['note.delete', 'a'],
      ['convo.delete', 'locked'],
      ['note.delete', 'locked'],
    ]);
    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ error: 'locked' });
  });

  test('as middleware, a bulk write stops at a refusal and goes on when all are allowed', async () => {
    const fn = jest.fn(({ conversationId }: { conversationId: string }) =>
      conversationId === 'locked'
        ? { allowed: false as const, reason: 'locked' }
        : { allowed: true as const },
    );
    hooks.writeGuards.push({ name: 'signoff', fn });
    const req = request();

    const refused = { res: response(), next: jest.fn() };
    guardBulkConversationWrite('convo.archive', async () => ['a', 'locked'])(
      req,
      refused.res,
      refused.next,
    );
    const allowed = { res: response(), next: jest.fn() };
    const list = jest.fn(async () => ['a', 'b']);
    guardBulkConversationWrite('convo.archive', list)(req, allowed.res, allowed.next);
    await settle();

    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.res.status).toHaveBeenCalledWith(423);
    expect(allowed.next).toHaveBeenCalledWith();
    expect(list).toHaveBeenCalledWith(req);
    expect(fn).toHaveBeenCalledWith(expect.objectContaining({ kind: 'convo.archive' }));
  });

  test('a new conversation or file is asked about with no conversation id', async () => {
    const run = async () => {
      const res = response();
      const next = jest.fn();
      guardNewWrite('file.upload')(request(), res, next);
      await settle();
      return { res, next };
    };
    expect((await run()).next).toHaveBeenCalledWith();

    const fn = jest.fn((): AddonDecision => ({ allowed: true }));
    hooks.writeGuards.push({ name: 'budgets', fn });
    expect((await run()).next).toHaveBeenCalledWith();
    expect(fn).toHaveBeenCalledWith({
      req: expect.anything(),
      userId: 'alice',
      conversationId: '',
      kind: 'file.upload',
    });

    fn.mockReturnValueOnce({ allowed: false, reason: 'No room' });
    const refused = await run();
    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.res.status).toHaveBeenCalledWith(423);
    expect(refused.res.json).toHaveBeenCalledWith({ error: 'No room', message: 'No room' });

    fn.mockImplementationOnce(() => {
      throw new Error('no store');
    });
    const unchecked = await run();
    expect(unchecked.next).not.toHaveBeenCalled();
    expect(unchecked.res.status).toHaveBeenCalledWith(423);
  });
});

describe('spend admission', () => {
  test('takes the run fields from the caller when its body has another shape', async () => {
    const fn = jest.fn(() => ({ allowed: true as const }));
    hooks.runAdmissions.push({ name: 'budgets', fn });
    const req = request({ model: 'agent-1', conversation_id: 'c1' });
    const res = response();

    expect(
      await refuseRun(req, res, { conversationId: 'c1', model: 'gpt-4o', endpoint: 'agents' }),
    ).toBe(false);
    expect(fn).toHaveBeenCalledWith({
      req,
      userId: 'alice',
      conversationId: 'c1',
      model: 'gpt-4o',
      endpoint: 'agents',
      signal: expect.any(AbortSignal),
    });
    expect(res.status).not.toHaveBeenCalled();
  });

  test("passes a chat run with its agent's model and answers 402 with the reason", async () => {
    const fn = jest.fn(() => ({ allowed: false as const, reason: 'Group budget spent' }));
    hooks.runAdmissions.push({ name: 'budgets', fn });
    const req = request({
      conversationId: 'c1',
      endpoint: 'agents',
      agent_id: 'agent_1',
      endpointOption: { agent: Promise.resolve({ id: 'agent_1', model: 'gpt-4o' }) },
    });
    const res = response();

    expect(await refuseRun(req, res)).toBe(true);
    expect(fn).toHaveBeenCalledWith({
      req,
      userId: 'alice',
      conversationId: 'c1',
      model: 'gpt-4o',
      endpoint: 'agents',
      signal: expect.any(AbortSignal),
    });
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({ error: 'Group budget spent' });
  });

  test('a field the caller passes replaces only that chat default', async () => {
    const fn = jest.fn(() => ({ allowed: true as const }));
    hooks.runAdmissions.push({ name: 'budgets', fn });
    const req = request({
      conversationId: 'new',
      endpoint: 'agents',
      endpointOption: { agent: Promise.resolve({ id: 'agent_1', model: 'gpt-4o' }) },
    });

    expect(await refuseRun(req, response(), { conversationId: 'made-for-the-run' })).toBe(false);
    expect(fn).toHaveBeenCalledWith({
      req,
      userId: 'alice',
      conversationId: 'made-for-the-run',
      model: 'gpt-4o',
      endpoint: 'agents',
      signal: expect.any(AbortSignal),
    });
  });

  test('onAdmitted hears of a run every admission allowed, and not of a refused one', async () => {
    const admitted = jest.fn();
    hooks.runAdmitted.push({ name: 'audit', fn: admitted });
    hooks.runAdmissions.push({ name: 'budgets', fn: () => ({ allowed: true as const }) });

    expect(await refuseRun(request({ conversationId: 'c1' }), response())).toBe(false);
    expect(admitted).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'c1' }));

    admitted.mockClear();
    hooks.runAdmissions.push({ name: 'signoff', fn: () => ({ allowed: false, reason: 'No' }) });
    expect(await refuseRun(request({ conversationId: 'c1' }), response())).toBe(true);
    expect(admitted).not.toHaveBeenCalled();
  });

  test('an admission that throws refuses the run, and is logged and audited', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    const later = jest.fn(() => ({ allowed: true as const }));
    const admitted = jest.fn();
    hooks.runAdmissions.push(
      {
        name: 'budgets',
        fn: async () => {
          throw new Error('no budget store');
        },
      },
      { name: 'signoff', fn: later },
    );
    hooks.runAdmitted.push({ name: 'audit', fn: admitted });
    const res = response();

    expect(await refuseRun(request({ conversationId: 'c1' }), res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({
      error: expect.stringContaining('could not be checked'),
    });
    expect(later).not.toHaveBeenCalled();
    expect(admitted).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('budgets'),
      expect.any(Error),
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'addon.failed',
        outcome: 'denied',
        actor: { type: 'system', name: 'budgets add-on' },
        target: { type: 'note', id: 'c1' },
        metadata: expect.objectContaining({
          addon: 'budgets',
          hook: 'spend.beforeRun',
          refused: 'run',
          error: 'Error',
          userId: 'alice',
        }),
      }),
    );
  });

  test('a throwing admission refuses a triggered run, and the audit names its source', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: () => {
        throw new TypeError('policy is undefined');
      },
    });
    const trigger = {
      mode: 'fire' as const,
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: 'o1' },
    };
    const req = Object.assign(request(), { _addonRunTrigger: trigger });
    const res = response();

    expect(await refuseRun(req, res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { type: 'run' },
        metadata: expect.objectContaining({ error: 'TypeError', triggerSource: 'schedule s1' }),
      }),
    );
  });

  test('an admission that gives no decision refuses the run', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: (() => undefined) as unknown as (typeof hooks.runAdmissions)[number]['fn'],
    });
    const res = response();

    expect(await refuseRun(request(), res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ error: 'no decision' }),
      }),
    );
  });

  test('the refusal does not wait for the audit log, and a failed audit write is logged', async () => {
    let failAudit: (error: Error) => void = () => undefined;
    setAddonAuditRecorder(
      () =>
        new Promise((_resolve, reject) => {
          failAudit = reject;
        }),
    );
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: () => {
        throw new Error('no budget store');
      },
    });
    const res = response();

    expect(await refuseRun(request(), res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);

    failAudit(new Error('audit store down'));
    await settle();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not be audited'),
      expect.any(Error),
    );
  });

  test('an admission that never answers refuses the run at the deadline, audited as timeout', async () => {
    jest.useFakeTimers();
    try {
      const audit = jest.fn(async () => undefined);
      setAddonAuditRecorder(audit);
      const seen: { signal?: AbortSignal } = {};
      hooks.runAdmissions.push({
        name: 'budgets',
        fn: (run) => {
          seen.signal = run.signal;
          return new Promise<never>(() => undefined);
        },
      });
      const res = response();

      const refused = refuseRun(request({ conversationId: 'c1' }), res);
      await jest.advanceTimersByTimeAsync(ADDON_DECISION_DEADLINE_MS);

      expect(await refused).toBe(true);
      // The admission is told the core stopped waiting, so it can skip its writes.
      expect(seen.signal?.aborted).toBe(true);
      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('could not be checked'),
      });
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ error: 'timeout' }) }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('a write guard that never answers refuses the write at the deadline', async () => {
    jest.useFakeTimers();
    try {
      hooks.writeGuards.push({ name: 'signoff', fn: () => new Promise<never>(() => undefined) });
      const res = response();

      const refused = refuseConversationWrite(request(), res, 'c1', 'tool.call');
      await jest.advanceTimersByTimeAsync(ADDON_DECISION_DEADLINE_MS);

      expect(await refused).toBe(true);
      expect(res.status).toHaveBeenCalledWith(423);
    } finally {
      jest.useRealTimers();
    }
  });

  test("an event's turn that could not be checked is answered as what is tried again", async () => {
    const event = () =>
      Object.assign(request({ conversationId: 'c1' }), asTurn({ triggered: true }));
    const fails = () => {
      throw new Error('no store');
    };
    hooks.runAdmissions.push({ name: 'budgets', fn: fails });
    hooks.writeGuards.push({ name: 'signoff', fn: fails });
    const run = response();
    const write = response();

    expect(await refuseRun(event(), run)).toBe(true);
    expect(await refuseConversationWrite(event(), write, 'c1', 'message.create')).toBe(true);
    expect(run.status).toHaveBeenCalledWith(503);
    expect(write.status).toHaveBeenCalledWith(503);
  });

  test("an add-on's refusal of an event's run stays final", async () => {
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: () => ({ allowed: false, reason: 'Budget spent' }),
    });
    const res = response();
    const req = Object.assign(request(), asTurn({ triggered: true }));

    expect(await refuseRun(req, res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({ error: 'Budget spent' });
  });

  test("the audit entry carries the requester's tenant", async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    hooks.runAdmissions.push({
      name: 'budgets',
      fn: () => {
        throw new Error('no budget store');
      },
    });
    const req = Object.assign(request(), { user: { id: 'alice', tenantId: 'tenant-a' } });

    expect(await refuseRun(req, response())).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-a' }));
  });

  test('an admission that answers in time keeps a signal that is never aborted', async () => {
    jest.useFakeTimers();
    try {
      const seen: { signal?: AbortSignal } = {};
      hooks.runAdmissions.push({
        name: 'budgets',
        fn: (run) => {
          seen.signal = run.signal;
          return { allowed: true };
        },
      });

      expect(await refuseRun(request(), response())).toBe(false);
      await jest.advanceTimersByTimeAsync(ADDON_DECISION_DEADLINE_MS);
      expect(seen.signal?.aborted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a refusal without a reason gets a neutral message, not a budget one', async () => {
    hooks.runAdmissions.push({
      name: 'signoff',
      fn: () => ({ allowed: false }) as unknown as AddonDecision,
    });
    const res = response();

    expect(await refuseRun(request(), res)).toBe(true);
    expect(res.json).toHaveBeenCalledWith({ error: 'This run was not allowed' });
  });

  test('onAdmitted is not an admission: one that throws is logged and the run starts', async () => {
    const audit = jest.fn(async () => undefined);
    setAddonAuditRecorder(audit);
    hooks.runAdmissions.push({ name: 'budgets', fn: () => ({ allowed: true as const }) });
    hooks.runAdmitted.push({
      name: 'audit',
      fn: () => {
        throw new Error('stream closed');
      },
    });
    const res = response();

    expect(await refuseRun(request(), res)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('audit'), expect.any(Error));
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('the caller the notes server is told of', () => {
  const asked = { userId: 'alice', conversationId: 'c1', tool: 'stage_out' };
  const broken = {
    name: 'broken',
    fn: () => {
      throw new Error('no groups store');
    },
  };

  test('is the user id alone without an add-on, for one with nothing to add and a failed one', async () => {
    expect(await describeNoteCaller(asked)).toEqual({ userId: 'alice' });
    hooks.callerDescribers.push({ name: 'groups', fn: () => undefined }, broken);
    expect(await describeNoteCaller(asked)).toEqual({ userId: 'alice' });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('broken'), expect.any(Error));
  });

  test('carries the fields of every add-on that answers, with the user id of the core', async () => {
    hooks.callerDescribers.push(
      broken,
      { name: 'groups', fn: async () => ({ groups: ['g1'], userId: 'bob' }) },
      { name: 'labels', fn: () => ({ label: 'x' }) },
    );
    expect(await describeNoteCaller(asked)).toEqual({
      groups: ['g1'],
      label: 'x',
      userId: 'alice',
    });
  });

  test('tells the add-on who started the run, and by which trigger', async () => {
    const fn = jest.fn(() => undefined);
    hooks.callerDescribers.push({ name: 'groups', fn });
    const trigger = {
      mode: 'fire' as const,
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: 'e1' },
    };
    await withAddonRunStart({ startedBy: 'person' }, () => describeNoteCaller(asked));
    await withAddonRunTrigger(trigger, () => describeNoteCaller(asked));
    await describeNoteCaller(asked);
    expect(fn.mock.calls).toEqual([
      [{ ...asked, startedBy: 'person' }],
      [{ ...asked, startedBy: 'trigger', trigger }],
      [{ ...asked, startedBy: 'unknown' }],
    ]);
  });

  test('does not wait past the deadline for an add-on that never answers', async () => {
    jest.useFakeTimers();
    try {
      hooks.callerDescribers.push(
        { name: 'hangs', fn: () => new Promise<never>(() => undefined) },
        { name: 'groups', fn: () => ({ groups: ['g1'] }) },
      );
      const caller = describeNoteCaller(asked);
      await jest.advanceTimersByTimeAsync(ADDON_DECISION_DEADLINE_MS);
      expect(await caller).toEqual({ groups: ['g1'], userId: 'alice' });
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('hangs'),
        expect.any(Error),
      );
    } finally {
      jest.useRealTimers();
    }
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

  test('report events reach every handler, and a failing one does not stop the others', async () => {
    const seen = jest.fn();
    const broken = jest.fn().mockRejectedValue(new Error('boom'));
    hooks.reportEvents.push({ name: 'broken', fn: broken }, { name: 'audit', fn: seen });
    const payload = { report: 'r1', userId: 'alice', place: 'server' as const };

    emitReportEvent('report.session.started', payload);
    await settle();

    expect(seen).toHaveBeenCalledWith('report.session.started', payload);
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
