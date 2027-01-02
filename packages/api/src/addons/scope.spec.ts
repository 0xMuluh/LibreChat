import type { Request, Response } from 'express';
import { currentAddonRunStart, readAddonRunTrigger } from './trigger';
import { asTurn } from '~/agents/chat/turn.helper';
import { addonRunScope } from './scope';

const user = { id: 'u1' };

const saved = {
  userId: 'u1',
  scheduleId: 's1',
  agent_id: 'a1',
  trigger: {
    subject: { kind: 'schedule', id: 's1' },
    delivery: { key: 'k0', event: { id: 'e0', type: 'schedule.occurrence', occurredAt: 1 } },
  },
};

/** A job saved by a run that the delivery of a `type` event started. */
const savedBy = (type: string) => ({
  userId: 'u1',
  agent_id: 'a1',
  trigger: { delivery: { key: 'k9', event: { id: 'd9', type, occurredAt: 1 } } },
});

/** A person's own request to go on with a paused run. */
const resume = (fields: object = {}) =>
  ({
    ...asTurn({ triggered: false }),
    path: '/resume',
    body: { conversationId: 'c1' },
    user,
    ...fields,
  }) as unknown as Request;

/** How the run of `req` was started, as code inside that run sees it. */
function startOf(req: Request, getJob: () => Promise<unknown>) {
  return new Promise<unknown>((resolve) =>
    addonRunScope({ getJob } as never)(req, {} as Response, () => resolve(currentAddonRunStart())),
  );
}

describe('addonRunScope', () => {
  it('runs a /resume request under the trigger of the paused run it continues', async () => {
    const req = resume();
    const trigger = {
      mode: 'continue',
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: 'e0' },
      deliveryId: 'k0',
      resumed: true,
    };
    expect(await startOf(req, async () => ({ metadata: saved }))).toEqual({
      startedBy: 'trigger',
      trigger,
    });
    expect(readAddonRunTrigger(req as never)).toEqual(trigger);
  });

  it('runs a resumed Discord /ask run under Discord', async () => {
    expect(await startOf(resume(), async () => ({ metadata: savedBy('discord.ask') }))).toEqual({
      startedBy: 'trigger',
      trigger: {
        mode: 'continue',
        source: { type: 'discord', id: 'd9' },
        event: { type: 'discord.ask', id: 'd9' },
        deliveryId: 'k9',
        resumed: true,
      },
    });
  });

  it("is a person's for their own turn, their own resume and a resumed queued turn", async () => {
    const person = { startedBy: 'person' };
    expect(await startOf(resume({ path: '/' }), jest.fn())).toEqual(person);
    expect(await startOf(resume(), async () => ({ metadata: { userId: 'u1' } }))).toEqual(person);
    expect(
      await startOf(resume(), async () => ({ metadata: savedBy('agent.queued-turn') })),
    ).toEqual(person);
  });

  it('is unknown for a resumed run that an unknown event type started', async () => {
    expect(await startOf(resume(), async () => ({ metadata: savedBy('invented.event') }))).toEqual({
      startedBy: 'unknown',
    });
  });

  it('is unknown, with no trigger, for a resume whose saved job says nothing of its start', async () => {
    const jobs: Array<() => Promise<unknown>> = [
      async () => undefined,
      async () => ({ metadata: { userId: 'u2' } }),
      async () => ({ metadata: { ...saved, userId: 'u2' } }),
      async () => {
        throw new Error('no store');
      },
    ];
    for (const getJob of jobs) {
      const req = resume();
      expect(await startOf(req, getJob)).toEqual({ startedBy: 'unknown' });
      expect(readAddonRunTrigger(req as never)).toBeUndefined();
    }
  });
});
