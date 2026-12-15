import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServerRequest } from '~/types/http';

/**
 * What started a run that no person started: a schedule's occurrence, a webhook or provider
 * event, a channel message, a background completion. Read only from a request the trigger host
 * signed (`req._isAgentTrigger`), so a person's own request cannot claim one.
 */
export interface RunTrigger {
  /** `fire` starts a conversation; `continue` adds a turn to one. */
  mode: 'fire' | 'continue';
  /** The trigger's source, such as `{ type: 'schedule', id: <schedule id> }`. */
  source: { type: string; id: string };
  /** The event, such as `{ type: 'schedule.occurrence', id: ... }`. */
  event: { type: string; id: string };
  /** The delivery's stable id, when the host sent one. */
  deliveryId?: string;
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** The event part of a trigger body field, or `undefined` when it is not one. */
function readEvent(value: unknown): Pick<RunTrigger, 'source' | 'event'> | undefined {
  const event = fields(value);
  const source = fields(event?.source);
  const sourceType = text(source?.type);
  const sourceId = text(source?.id);
  const eventType = text(event?.type);
  const eventId = text(event?.id);
  if (!sourceType || !sourceId || !eventType || !eventId) {
    return undefined;
  }
  return { source: { type: sourceType, id: sourceId }, event: { type: eventType, id: eventId } };
}

/**
 * The trigger of a run the trigger host started, from the fields it puts in the chat body
 * (`packages/api/src/agents/triggers/host.ts`): `agentTrigger` for a fire, `agentEventDelivery`
 * or `agentEvent` for a turn added to a conversation, `agentCompletion` for a background or
 * subagent result; and a channel's run, which arrives with an API key bound to it
 * (`apiKeyBinding`, set by the key check). `undefined` for a person's request, whatever its body
 * holds.
 */
export function readRunTrigger(
  req?: Pick<ServerRequest, 'body'> & {
    _isAgentTrigger?: boolean;
    apiKeyBinding?: { kind: string; id: string };
  },
): RunTrigger | undefined {
  const binding = req?.apiKeyBinding;
  if (binding?.kind === 'channel_run') {
    // A Slack or Discord channel's run, which its gateway posts with a key bound to the run.
    const [channelId, runId] = binding.id.split('/');
    return channelId && runId
      ? {
          mode: 'fire',
          source: { type: 'channel', id: channelId },
          event: { type: 'channel.message', id: runId },
        }
      : undefined;
  }
  if (req?._isAgentTrigger !== true) {
    return undefined;
  }
  const body = fields(req.body);
  const fire = fields(body?.agentTrigger);
  if (fire) {
    const read = readEvent(fire.event);
    return read
      ? ({ mode: 'fire', ...read, deliveryId: text(fire.deliveryId) } satisfies RunTrigger)
      : undefined;
  }
  const delivery = fields(body?.agentEventDelivery);
  const read = readEvent(delivery?.event) ?? readEvent(body?.agentEvent);
  if (read) {
    return {
      mode: 'continue',
      ...read,
      deliveryId: text(delivery?.deliveryKey),
    } satisfies RunTrigger;
  }
  const completion = fields(body?.agentCompletion);
  const sourceId = text(completion?.sourceId);
  return sourceId
    ? ({
        mode: 'continue',
        source: { type: 'internal', id: sourceId },
        event: { type: 'completion', id: sourceId },
      } satisfies RunTrigger)
    : undefined;
}

const current = new AsyncLocalStorage<RunTrigger>();

/**
 * Runs `fn` with `trigger` as the current run's trigger, so the note events the run raises
 * (its agent's cells) carry it. Without a trigger `fn` runs as it is.
 */
export function withRunTrigger<T>(trigger: RunTrigger | undefined, fn: () => T): T {
  return trigger ? current.run(trigger, fn) : fn();
}

/** The trigger of the run this code belongs to, if a trigger started it. */
export function currentRunTrigger(): RunTrigger | undefined {
  return current.getStore();
}
