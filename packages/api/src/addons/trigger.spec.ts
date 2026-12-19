import type { Request, Response } from 'express';
import {
  addonRunScope,
  currentAddonRunTrigger,
  readAddonRunTrigger,
  withAddonRunTrigger,
} from './trigger';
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

describe('addonRunScope', () => {
  const saved = {
    userId: 'u1',
    scheduleId: 's1',
    agent_id: 'a1',
    trigger: {
      subject: { kind: 'schedule', id: 's1' },
      delivery: { key: 'k0', event: { id: 'e0', type: 'schedule.occurrence', occurredAt: 1 } },
    },
  };

  function run(req: Partial<Request>, job: unknown) {
    const jobs = { getJob: jest.fn().mockResolvedValue(job) };
    return new Promise<unknown>((resolve) =>
      addonRunScope(jobs as never)(req as Request, {} as Response, () =>
        resolve(currentAddonRunTrigger()),
      ),
    );
  }

  it('runs a /resume request under the trigger of the paused run it continues', async () => {
    const req = { path: '/resume', body: { conversationId: 'c1' }, user } as Partial<Request>;
    const trigger = {
      mode: 'continue',
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: 'e0' },
      deliveryId: 'k0',
      resumed: true,
    };
    expect(await run(req, { metadata: saved })).toEqual(trigger);
    expect(readAddonRunTrigger(req as never)).toEqual(trigger);
  });

  it('runs a resumed Discord /ask run under Discord', async () => {
    const req = { path: '/resume', body: { conversationId: 'c1' }, user } as Partial<Request>;
    const asked = {
      userId: 'u1',
      agent_id: 'a1',
      trigger: { delivery: { key: 'k9', event: { id: 'd9', type: 'discord.ask', occurredAt: 1 } } },
    };
    expect(await run(req, { metadata: asked })).toEqual({
      mode: 'continue',
      source: { type: 'discord', id: 'd9' },
      event: { type: 'discord.ask', id: 'd9' },
      deliveryId: 'k9',
      resumed: true,
    });
  });

  it("gives a person's own resume, and a job saved for someone else, no trigger", async () => {
    const own = { path: '/resume', body: { conversationId: 'c1' }, user } as Partial<Request>;
    expect(await run(own, { metadata: { userId: 'u1' } })).toBeUndefined();
    const other = { path: '/resume', body: { conversationId: 'c1' }, user: { id: 'u2' } };
    expect(await run(other as Partial<Request>, { metadata: saved })).toBeUndefined();
  });
});
