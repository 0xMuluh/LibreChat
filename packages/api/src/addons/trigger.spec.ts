import { currentAddonRunTrigger, readAddonRunTrigger, withAddonRunTrigger } from './trigger';

const event = (type: string, id: string, source: { type: string; id: string }) => ({
  id,
  type,
  occurredAt: 1,
  source,
});

describe('readAddonRunTrigger', () => {
  it('reads a fire', () => {
    const body = {
      agentTrigger: {
        version: 1,
        deliveryId: 'd1',
        event: event('schedule.occurrence', 'e1', { type: 'schedule', id: 's1' }),
      },
    };
    expect(readAddonRunTrigger({ _isAgentTrigger: true, body })).toEqual({
      mode: 'fire',
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: 'e1' },
      deliveryId: 'd1',
    });
  });

  it('reads a delivery into a conversation, then an event, then a completion', () => {
    const delivered = {
      agentEventDelivery: {
        deliveryKey: 'k1',
        event: event('issues.opened', 'e2', { type: 'subscription', id: 'sub1' }),
      },
    };
    expect(readAddonRunTrigger({ _isAgentTrigger: true, body: delivered })).toEqual({
      mode: 'continue',
      source: { type: 'subscription', id: 'sub1' },
      event: { type: 'issues.opened', id: 'e2' },
      deliveryId: 'k1',
    });
    const evented = { agentEvent: event('ping', 'e3', { type: 'webhook', id: 'w1' }) };
    expect(readAddonRunTrigger({ _isAgentTrigger: true, body: evented })).toMatchObject({
      mode: 'continue',
      source: { type: 'webhook', id: 'w1' },
    });
    const completed = { agentCompletion: { version: 1, sourceId: 'task-1' } };
    expect(readAddonRunTrigger({ _isAgentTrigger: true, body: completed })).toEqual({
      mode: 'continue',
      source: { type: 'internal', id: 'task-1' },
      event: { type: 'completion', id: 'task-1' },
    });
  });

  it('reads nothing from a request the trigger host did not sign', () => {
    const body = {
      agentTrigger: { version: 1, event: event('x', 'e', { type: 'schedule', id: 's' }) },
    };
    expect(readAddonRunTrigger({ body })).toBeUndefined();
    expect(readAddonRunTrigger({ _isAgentTrigger: false, body })).toBeUndefined();
  });

  it('reads nothing from a malformed trigger', () => {
    const body = { agentTrigger: { event: { type: 'x', id: 'e', source: { type: '' } } } };
    expect(readAddonRunTrigger({ _isAgentTrigger: true, body })).toBeUndefined();
    expect(readAddonRunTrigger({ _isAgentTrigger: true, body: {} })).toBeUndefined();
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
