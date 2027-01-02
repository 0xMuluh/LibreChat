import {
  withAddonRunStart,
  readAddonRunStart,
  readAddonRunTrigger,
  withAddonRunTrigger,
  currentAddonRunStart,
  currentAddonRunTrigger,
} from './trigger';
import { createBackgroundToolCompletionWakeupHandler } from '~/agents/backgroundCompletionWakeup';
import { createSubagentCompletionWakeupHandler } from '~/agents/subagentCompletionWakeup';
import { EVENT_ACTOR_DETACHED_COMPLETION_TYPE } from '~/agents/triggers/detachedAction';
import { createAgentQueuedTurnLifecycle } from '~/agents/queuedTurns';
import { SESSION_START_EVENT } from '~/agents/sessions/origin';
import { asTurn } from '~/agents/chat/turn.helper';

const user = { id: 'u1' };

const event = (type: string, id: string, source: { type: string; id: string }) => ({
  id,
  type,
  occurredAt: 1_797_328_800_000,
  source,
});

describe('readAddonRunTrigger', () => {
  it("reads a schedule's occurrence, and its Run now", () => {
    const fire = {
      version: 1,
      event: event('schedule.occurrence', 'e1', { type: 'schedule', id: 's1' }),
    };
    const body = { agent_id: 'a1', clientRequestId: 'k1', agentTrigger: fire };
    expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toEqual({
      mode: 'fire',
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: 'e1' },
      deliveryId: 'k1',
    });
    const manual = { ...body, agentTrigger: { ...fire, metadata: { manual: true } } };
    expect(
      readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body: manual }),
    ).toMatchObject({
      source: { type: 'schedule', id: 's1' },
      manual: true,
    });
  });

  it("reads a subscription's event and its Run now, and an API key's event", () => {
    const fire = (type: string, source: { type: string; id: string }) => ({
      clientRequestId: 'k2',
      agentTrigger: { version: 1, event: event(type, 'e2', source) },
    });
    const subscription = { type: 'subscription', id: 'sub1' };
    expect(
      readAddonRunTrigger({
        ...asTurn({ triggered: true }),
        user,
        body: fire('github.issues.opened', subscription),
      }),
    ).toEqual({
      mode: 'fire',
      source: { type: 'subscription', id: 'sub1' },
      event: { type: 'github.issues.opened', id: 'e2' },
      deliveryId: 'k2',
    });
    expect(
      readAddonRunTrigger({
        ...asTurn({ triggered: true }),
        user,
        body: fire('subscription.manual', subscription),
      }),
    ).toMatchObject({ event: { type: 'subscription.manual' }, manual: true });
    expect(
      readAddonRunTrigger({
        ...asTurn({ triggered: true }),
        user,
        body: fire('lims.run', { type: 'remote_api_key', id: 'key1' }),
      }),
    ).toMatchObject({ source: { type: 'remote_api_key', id: 'key1' } });
  });

  it("names a delivery that acts for nobody by its event's source, such as Discord", () => {
    const ask = event('discord.ask', 'e3', { type: 'discord', id: 'd1' });
    const body = { clientRequestId: 'k3', agentTrigger: { version: 1, event: ask } };
    expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toEqual({
      mode: 'fire',
      source: { type: 'discord', id: 'd1' },
      event: { type: 'discord.ask', id: 'e3' },
      deliveryId: 'k3',
    });
  });

  it('gives a turn that reports earlier work the trigger of the run that began it', () => {
    const began = { id: 'e0', type: 'schedule.occurrence', occurredAt: 1 };
    const body = {
      clientRequestId: 'k9',
      agentEvent: event('subagent.completion', 'e9', { type: 'internal', id: 'task-1' }),
      agentCompletion: {
        version: 1,
        sourceId: 'task-1',
        trigger: {
          subject: { kind: 'schedule', id: 's1' },
          origin: { agentId: 'a1', delivery: { key: 'k0', event: began } },
        },
      },
    };
    expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toEqual({
      mode: 'continue',
      source: { type: 'schedule', id: 's1' },
      event: { type: 'subagent.completion', id: 'e9' },
      deliveryId: 'k9',
      origin: { event: { type: 'schedule.occurrence', id: 'e0' } },
    });
  });

  it("gives a person's own turns the trigger host delivers no trigger", () => {
    const internal = (type: string, id: string) => event(type, id, { type: 'internal', id });
    const queued = { clientRequestId: 'k4', agentEvent: internal('queued_turn', 'queued') };
    const started = {
      clientRequestId: 'k5',
      agentTrigger: { version: 1, event: internal('session.start', 'session') },
    };
    const woken = {
      clientRequestId: 'k6',
      agentEvent: internal('subagent.completion', 'task-2'),
      agentCompletion: { version: 1, sourceId: 'task-2' },
    };
    for (const body of [queued, started, woken]) {
      expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toBeUndefined();
    }
  });

  it("gives the wake-up for a task a person's queued turn began no trigger", () => {
    const began = { id: 'e0', type: 'queued_turn', occurredAt: 1 };
    const body = {
      clientRequestId: 'k7',
      agentEvent: event('subagent.completion', 'e7', { type: 'internal', id: 'task-3' }),
      agentCompletion: {
        version: 1,
        sourceId: 'task-3',
        trigger: { origin: { agentId: 'a1', delivery: { key: 'k0', event: began } } },
      },
    };
    expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toBeUndefined();
  });

  it('keeps Discord as the source of a wake-up for a task a Discord /ask run began', () => {
    const began = { id: 'd0', type: 'discord.ask', occurredAt: 1 };
    const body = {
      clientRequestId: 'k8',
      agentEvent: event('subagent.completion', 'e8', { type: 'internal', id: 'task-4' }),
      agentCompletion: {
        version: 1,
        sourceId: 'task-4',
        trigger: { origin: { agentId: 'a1', delivery: { key: 'k0', event: began } } },
      },
    };
    expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toMatchObject({
      mode: 'continue',
      source: { type: 'discord', id: 'd0' },
      event: { type: 'subagent.completion', id: 'e8' },
      origin: { event: { type: 'discord.ask', id: 'd0' } },
    });
  });

  it('reads nothing from a request the trigger host did not sign', () => {
    const body = {
      clientRequestId: 'k1',
      agentTrigger: {
        version: 1,
        event: event('schedule.occurrence', 'e1', { type: 'schedule', id: 's1' }),
      },
    };
    expect(readAddonRunTrigger({ user, body })).toBeUndefined();
    expect(readAddonRunTrigger({ ...asTurn({ triggered: false }), user, body })).toBeUndefined();
  });

  it('marks a trigger the server cannot read as unreadable', () => {
    const body = {
      agentTrigger: { version: 1, event: event('x', 'e', { type: 'subscription', id: ' ' }) },
    };
    expect(readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body })).toEqual({
      mode: 'fire',
      source: { type: 'unreadable', id: '' },
      event: { type: 'unknown', id: '' },
    });
  });

  it('returns what the run scope found for the request', () => {
    const body = {
      clientRequestId: 'k1',
      agentTrigger: {
        version: 1,
        event: event('schedule.occurrence', 'e1', { type: 'schedule', id: 's1' }),
      },
    };
    expect(
      readAddonRunTrigger({ ...asTurn({ triggered: true }), user, body, _addonRunTrigger: null }),
    ).toBeUndefined();
  });
});

describe('withAddonRunTrigger', () => {
  const trigger = {
    mode: 'fire' as const,
    source: { type: 'schedule', id: 's1' },
    event: { type: 'schedule.occurrence', id: 'e1' },
  };

  it('keeps the trigger through awaits inside the run, and not outside it', async () => {
    const seen = await withAddonRunTrigger(trigger, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentAddonRunTrigger();
    });
    expect(seen).toBe(trigger);
    expect(currentAddonRunTrigger()).toBeUndefined();
  });

  it('runs without a trigger as it is', () => {
    expect(withAddonRunTrigger(undefined, () => currentAddonRunTrigger())).toBeUndefined();
  });
});

describe('readAddonRunTrigger for channels', () => {
  it("reads a channel run from its key's binding", () => {
    const binding = { kind: 'channel_run', id: 'ch1/run1' };
    expect(readAddonRunTrigger({ body: {}, apiKeyBinding: binding })).toEqual({
      mode: 'fire',
      source: { type: 'channel', id: 'ch1' },
      event: { type: 'channel.message', id: 'run1' },
    });
  });

  it('reads nothing from a key bound to something else', () => {
    expect(
      readAddonRunTrigger({ body: {}, apiKeyBinding: { kind: 'other', id: 'x' } }),
    ).toBeUndefined();
  });
});

describe('readAddonRunStart', () => {
  const internal = (type: string) => event(type, 'e1', { type: 'internal', id: 'server' });
  const delivered = (body: object) => ({
    ...asTurn({ triggered: true }),
    user,
    body: { clientRequestId: 'k1', ...body },
  });
  /** The wake-up for work of a run that the delivery of a `began` event started. */
  const wakeup = (began: string) => ({
    agentEvent: internal('subagent.completion'),
    agentCompletion: {
      version: 1,
      sourceId: 'task-1',
      trigger: {
        origin: {
          agentId: 'a1',
          delivery: { key: 'k0', event: { id: 'e0', type: began, occurredAt: 1 } },
        },
      },
    },
  });

  /** The event types of the deliveries the server makes for a person, from the code that does. */
  async function followUpEvents(): Promise<string[]> {
    const enqueue = jest.fn().mockResolvedValue({ deliveryKey: 'd1' });
    const task = { userId: 'u1', taskId: 't1', parentAgentId: 'agent_1', createdAt: 1 };
    const branch = { conversationId: 'c1', parentMessageId: 'm1' };
    const subagent = { ...task, ...branch, parentConversationId: 'c1', subagentType: 'researcher' };
    await createSubagentCompletionWakeupHandler(enqueue)({ ...subagent, threadId: 'th1' });
    const toolWakeup = createBackgroundToolCompletionWakeupHandler(enqueue, jest.fn(), jest.fn());
    await toolWakeup({ ...task, ...branch, toolCallId: 'call1', toolName: 'slow' });
    const { schedule } = createAgentQueuedTurnLifecycle({
      methods: { reserveAgentQueuedTurnDelivery: async () => ({ outcome: 'reserved' }) },
      enqueue,
    } as never);
    const turn = { ...branch, queuedTurnId: 'q1', user: 'u1', agentId: 'agent_1', text: 'Hi' };
    // The queue is a mock that gives no matching receipt; only what it was given matters here.
    await expect(schedule({ ...turn, createdAt: new Date() } as never)).rejects.toThrow();
    return [
      ...enqueue.mock.calls.map(([envelope]) => envelope.event.type),
      SESSION_START_EVENT,
      EVENT_ACTOR_DETACHED_COMPLETION_TYPE,
    ];
  }

  it("is a person for a person's own turn", () => {
    expect(readAddonRunStart({ ...asTurn({ triggered: false }), user, body: {} })).toEqual({
      startedBy: 'person',
    });
  });

  it('is a person for every delivery that goes on with what they began', async () => {
    const types = await followUpEvents();
    expect(new Set(types).size).toBe(5);
    for (const type of types) {
      const start = { startedBy: 'person' };
      expect(readAddonRunStart(delivered({ agentEvent: internal(type) }))).toEqual(start);
      expect(readAddonRunStart(delivered(wakeup(type)))).toEqual(start);
      const agentEventDelivery = { deliveryKey: 'k1', event: internal(type) };
      expect(readAddonRunStart(delivered({ agentEventDelivery }))).toEqual(start);
    }
  });

  it('is unknown for an event type it does not know, and for the wake-up of its work', () => {
    const invented = internal('invented.event');
    for (const body of [
      { agentTrigger: { version: 1, event: invented } },
      { agentEvent: invented },
      { agentEventDelivery: { deliveryKey: 'k1', event: invented } },
      wakeup('invented.event'),
      {},
    ]) {
      expect(readAddonRunStart(delivered(body))).toEqual({ startedBy: 'unknown' });
    }
  });

  it('is unknown where nobody proved who sent the request', () => {
    expect(readAddonRunStart()).toEqual({ startedBy: 'unknown' });
    expect(readAddonRunStart({ user, body: {} })).toEqual({ startedBy: 'unknown' });
    expect(readAddonRunStart({ ...asTurn({ triggered: false }), body: {} })).toEqual({
      startedBy: 'unknown',
    });
    expect(
      readAddonRunStart({
        ...asTurn({ triggered: false }),
        user,
        apiKeyBinding: { kind: 'other', id: 'x' },
      }),
    ).toEqual({ startedBy: 'unknown' });
  });

  it('is the trigger wherever the run has one, a channel and an unreadable one included', () => {
    const scheduled = event('schedule.occurrence', 'e1', { type: 'schedule', id: 's1' });
    const unreadable = event('x', 'e', { type: 'subscription', id: ' ' });
    const requests = [
      delivered({ agentTrigger: { version: 1, event: scheduled } }),
      delivered({ agentTrigger: { version: 1, event: unreadable } }),
      { ...asTurn({ triggered: false }), user, apiKeyBinding: { kind: 'channel_run', id: 'c/r' } },
    ];
    for (const req of requests) {
      const trigger = readAddonRunTrigger(req);
      expect(trigger).toBeDefined();
      expect(readAddonRunStart(req)).toEqual({ startedBy: 'trigger', trigger });
    }
  });
});

describe('withAddonRunStart', () => {
  it('keeps two runs at once apart, and is unknown outside a run', async () => {
    const run = (startedBy: 'person' | 'unknown') =>
      withAddonRunStart({ startedBy }, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return currentAddonRunStart();
      });
    expect(await Promise.all([run('person'), run('unknown')])).toEqual([
      { startedBy: 'person' },
      { startedBy: 'unknown' },
    ]);
    expect(currentAddonRunStart()).toEqual({ startedBy: 'unknown' });
  });
});
