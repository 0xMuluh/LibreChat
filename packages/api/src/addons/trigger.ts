import { AsyncLocalStorage } from 'node:async_hooks';
import type { Delivery, RunTrigger } from '~/agents/authority/trigger';
import type { ExecutionContext } from '~/agents/authority/context';
import { createTriggerExecutionContext } from '~/agents/authority/context';
import { isTriggered, readTurnKind } from '~/agents/chat/origin';

/**
 * What started a run that no person started: a schedule's occurrence, a webhook or provider
 * event, a channel message, a background completion. Taken from the run's execution context,
 * which the server builds from a request only the trigger host can make, or from an API key
 * bound to a channel's run; never from a field a caller sets.
 */
export interface AddonRunTrigger {
  /** `fire` starts a conversation; `continue` adds a turn to one, a resumed turn included. */
  mode: 'fire' | 'continue';
  /**
   * Who the run acts for: `schedule`, `subscription`, `remote_api_key` or `channel`, by its
   * id. For a delivery that acts for no subject, the source its event names (such as
   * `discord`); `unreadable` for a trigger request the server will refuse.
   */
  source: { type: string; id: string };
  /** The event the delivery carried, such as `{ type: 'schedule.occurrence', id: ... }`. */
  event: { type: string; id: string };
  /** The delivery's key in the trigger queue, when it has one. */
  deliveryId?: string;
  /** Started by its owner's hand (a schedule's or a subscription's Run now). */
  manual?: boolean;
  /** A turn resumed after an approval pause. */
  resumed?: boolean;
  /** On a turn that reports work an earlier run began: the event that started that run. */
  origin?: { event: { type: string; id: string } };
}

/**
 * Who started a run. `trigger`: it has an {@link AddonRunTrigger}. `person`: the server knows that
 * a person did, in this request or in the earlier run this one goes on with. `unknown`:
 * everything else, such as an event type this file does not know, and code outside any run.
 */
export type AddonRunStarter = 'person' | 'trigger' | 'unknown';

/** What a run's code is told of its start; `trigger` is set only when one started it. */
export interface AddonRunStart {
  startedBy: AddonRunStarter;
  trigger?: AddonRunTrigger;
}

export type TriggerRequest = {
  body?: unknown;
  user?: { id?: string; tenantId?: string | null } | null;
  apiKeyBinding?: { kind: string; id: string };
  _addonRunTrigger?: AddonRunTrigger | null;
};

const SUBJECT_SOURCES = {
  schedule: 'schedule',
  subscription: 'subscription',
  key: 'remote_api_key',
} as const;

const UNKNOWN_EVENT = { type: 'unknown', id: '' };

/**
 * The outside source of an event type only the server writes for a delivery that acts for no
 * subject, keyed as the core keys a Discord `/ask` (`channels/discord/ask.ts`). Its id is the
 * event's, as the source the trigger host names on such an event.
 */
const OUTSIDE_EVENT_SOURCES: Record<string, string> = { 'discord.ask': 'discord' };

/**
 * The events of deliveries the server makes to go on with a run: a turn its user queued, a session
 * they started, and a background tool, a subagent or an actor's action that finished.
 */
const FOLLOW_UP_EVENTS: ReadonlySet<string> = new Set([
  'agent.queued-turn',
  'agent.session.start',
  'background-tool.completion',
  'subagent.completion',
  'librechat.event_actor.detached_completion',
]);

function outsideSourceOf(delivery?: Delivery): AddonRunTrigger['source'] | undefined {
  const type = delivery ? OUTSIDE_EVENT_SOURCES[delivery.event.type] : undefined;
  return type && delivery ? { type, id: delivery.event.id } : undefined;
}

/**
 * The add-on view of a run's execution context. Undefined for a run no trigger started, and for
 * a person's own turn the trigger host delivers. `named` is the source the delivery's event
 * names, for one that acts for no subject.
 */
export function addonTriggerOf(
  context: ExecutionContext | undefined,
  mode: AddonRunTrigger['mode'],
  named?: AddonRunTrigger['source'],
): AddonRunTrigger | undefined {
  const source = context?.source;
  if (source?.type !== 'trigger') return;
  const { subject, delivery, origin } = source;
  // A delivery that acts for no subject is a person's own turn (a queued turn, a session start,
  // the result of their own task) unless it, or the run whose work it reports, came from an
  // outside source: the request's event names it, or the saved delivery's event type does, as
  // on a resumed run or a task's wake-up. Work a schedule, subscription or key began keeps that
  // subject, so its lineage is not lost here.
  const from = subject
    ? { type: SUBJECT_SOURCES[subject.kind], id: subject.id }
    : (named ?? outsideSourceOf(delivery) ?? outsideSourceOf(origin?.delivery));
  if (!from) return;
  const event = delivery
    ? { type: delivery.event.type, id: delivery.event.id }
    : { ...UNKNOWN_EVENT };
  const began = origin?.delivery?.event;
  return {
    mode: source.resumed ? 'continue' : mode,
    source: from,
    event,
    ...(delivery?.key && { deliveryId: delivery.key }),
    ...(source.manual && { manual: true }),
    ...(source.resumed && { resumed: true }),
    ...(began && { origin: { event: { type: began.type, id: began.id } } }),
  };
}

/**
 * Whether a delivery without a trigger goes on with what a person began: its own event and, on a
 * turn that reports earlier work, the event of the run that began it are both follow-ups. Work
 * from a person's own turn keeps no origin, and work from a follow-up keeps the follow-up's.
 */
function isFollowUp({ delivery, origin }: RunTrigger): boolean {
  const deliveries = origin ? [delivery, origin.delivery] : [delivery];
  return deliveries.every((made) => made != null && FOLLOW_UP_EVENTS.has(made.event.type));
}

/** Who started the run of a trigger host's request or a saved job, with {@link addonTriggerOf}. */
export function addonStartOf(
  context: ExecutionContext | undefined,
  mode: AddonRunTrigger['mode'],
  named?: AddonRunTrigger['source'],
): AddonRunStart {
  const trigger = addonTriggerOf(context, mode, named);
  if (trigger) return { startedBy: 'trigger', trigger };
  const source = context?.source;
  return { startedBy: source?.type === 'trigger' && isFollowUp(source) ? 'person' : 'unknown' };
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value != null && typeof value === 'object' ? (value as Fields) : {};
}

function modeOf(body: unknown): AddonRunTrigger['mode'] {
  return fields(body).agentTrigger != null ? 'fire' : 'continue';
}

/**
 * The source the trigger host named on the event of a delivery that acts for no subject, such
 * as Discord's `/ask`. Only the trigger host makes these requests, so the field is the server's.
 */
function namedSource(body: unknown): AddonRunTrigger['source'] | undefined {
  const { agentTrigger, agentEventDelivery, agentEvent } = fields(body);
  const event = fields(agentTrigger).event ?? fields(agentEventDelivery).event ?? agentEvent;
  const { type, id } = fields(fields(event).source);
  return typeof type === 'string' && type && type !== 'internal'
    ? { type, id: typeof id === 'string' ? id : '' }
    : undefined;
}

/**
 * What starts or continues the run of a request. A channel's run arrives with an API key bound
 * to it (`apiKeyBinding`, set by the key check, and by the background worker from the run's
 * stored key). A trigger host request gets the trigger of the context the server builds for it;
 * one the server cannot build a context for is `unreadable`, so a check that admits only known
 * sources refuses it. A person's request has no trigger, whatever its body holds.
 */
export function readAddonRunStart(req?: TriggerRequest): AddonRunStart {
  const binding = req?.apiKeyBinding;
  if (binding?.kind === 'channel_run') {
    // A Slack or Discord channel's run, which its gateway posts with a key bound to the run.
    const [channelId, runId] = binding.id.split('/');
    return {
      startedBy: 'trigger',
      trigger: {
        mode: 'fire',
        source: { type: 'channel', id: channelId || binding.id },
        event: { type: 'channel.message', id: runId ?? '' },
      },
    };
  }
  if (!req?.user?.id) return { startedBy: 'unknown' };
  if (!isTriggered(req)) {
    return { startedBy: !binding && readTurnKind(req) === 'user' ? 'person' : 'unknown' };
  }
  try {
    const context = createTriggerExecutionContext(
      req as Parameters<typeof createTriggerExecutionContext>[0],
    );
    return addonStartOf(context, modeOf(req.body), namedSource(req.body));
  } catch {
    return {
      startedBy: 'trigger',
      trigger: {
        mode: modeOf(req.body),
        source: { type: 'unreadable', id: '' },
        event: { ...UNKNOWN_EVENT },
      },
    };
  }
}

/**
 * The trigger of the run a request starts or continues, if one started it. A request
 * `addonRunScope` saw gets what it found.
 */
export function readAddonRunTrigger(req?: TriggerRequest): AddonRunTrigger | undefined {
  if (req && Object.prototype.hasOwnProperty.call(req, '_addonRunTrigger')) {
    return req._addonRunTrigger ?? undefined;
  }
  return readAddonRunStart(req).trigger;
}

const current = new AsyncLocalStorage<AddonRunStart>();

/** Runs `fn`, and all it starts, as part of a run that began with `start`. */
export function withAddonRunStart<T>(start: AddonRunStart, fn: () => T): T {
  return current.run(start, fn);
}

/**
 * Runs `fn` with `trigger` as the current run's trigger, so the note events the run raises
 * (its agent's cells) carry it. Without a trigger `fn` runs as it is.
 */
export function withAddonRunTrigger<T>(trigger: AddonRunTrigger | undefined, fn: () => T): T {
  return trigger ? withAddonRunStart({ startedBy: 'trigger', trigger }, fn) : fn();
}

/** How the run this code belongs to was started; `unknown` outside a run. */
export function currentAddonRunStart(): AddonRunStart {
  return current.getStore() ?? { startedBy: 'unknown' };
}

/** The trigger of the run this code belongs to, if a trigger started it. */
export function currentAddonRunTrigger(): AddonRunTrigger | undefined {
  return current.getStore()?.trigger;
}
