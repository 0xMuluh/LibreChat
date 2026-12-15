import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ExecutionContext } from '~/agents/authority/context';
import { createTriggerExecutionContext, restoreExecutionContext } from '~/agents/authority/context';
import { readResumeJob } from '~/schedules/resume';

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
   * id; `internal` for a delivery the server made for itself that acts for nobody, and
   * `unreadable` for a trigger request the server will refuse.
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

type TriggerRequest = {
  body?: unknown;
  user?: { id?: string; tenantId?: string | null } | null;
  _isAgentTrigger?: boolean;
  apiKeyBinding?: { kind: string; id: string };
  _addonRunTrigger?: AddonRunTrigger | null;
};

const SUBJECT_SOURCES = {
  schedule: 'schedule',
  subscription: 'subscription',
  key: 'remote_api_key',
} as const;

const UNKNOWN_EVENT = { type: 'unknown', id: '' };

/** The add-on view of a run's execution context. Undefined for a run no trigger started. */
export function addonTriggerOf(
  context: ExecutionContext | undefined,
  mode: AddonRunTrigger['mode'],
): AddonRunTrigger | undefined {
  const source = context?.source;
  if (source?.type !== 'trigger') return;
  const { subject, delivery, origin } = source;
  const event = delivery
    ? { type: delivery.event.type, id: delivery.event.id }
    : { ...UNKNOWN_EVENT };
  const began = origin?.delivery?.event;
  return {
    mode: source.resumed ? 'continue' : mode,
    source: subject
      ? { type: SUBJECT_SOURCES[subject.kind], id: subject.id }
      : { type: 'internal', id: delivery?.key ?? event.id },
    event,
    ...(delivery?.key && { deliveryId: delivery.key }),
    ...(source.manual && { manual: true }),
    ...(source.resumed && { resumed: true }),
    ...(began && { origin: { event: { type: began.type, id: began.id } } }),
  };
}

function modeOf(body: unknown): AddonRunTrigger['mode'] {
  const fields = body != null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  return fields.agentTrigger != null ? 'fire' : 'continue';
}

/**
 * The trigger of the run a request starts or continues. A request {@link addonRunScope} saw
 * gets what it found. A channel's run arrives with an API key bound to it (`apiKeyBinding`,
 * set by the key check, and by the background worker from the run's stored key). A trigger
 * host request gets the trigger of the context the server builds for it; one the server
 * cannot build a context for is `unreadable`, so a check that admits only known sources
 * refuses it. Undefined for a person's request, whatever its body holds.
 */
export function readAddonRunTrigger(req?: TriggerRequest): AddonRunTrigger | undefined {
  if (req && Object.prototype.hasOwnProperty.call(req, '_addonRunTrigger')) {
    return req._addonRunTrigger ?? undefined;
  }
  const binding = req?.apiKeyBinding;
  if (binding?.kind === 'channel_run') {
    // A Slack or Discord channel's run, which its gateway posts with a key bound to the run.
    const [channelId, runId] = binding.id.split('/');
    return {
      mode: 'fire',
      source: { type: 'channel', id: channelId || binding.id },
      event: { type: 'channel.message', id: runId ?? '' },
    };
  }
  if (req?._isAgentTrigger !== true || !req.user?.id) return;
  try {
    const context = createTriggerExecutionContext(
      req as Parameters<typeof createTriggerExecutionContext>[0],
    );
    return addonTriggerOf(context, modeOf(req.body));
  } catch {
    return {
      mode: modeOf(req.body),
      source: { type: 'unreadable', id: '' },
      event: { ...UNKNOWN_EVENT },
    };
  }
}

/**
 * The trigger of the paused run a `/resume` request continues, from its saved job: the
 * owner's approval arrives on their own session, which names no trigger.
 */
async function readResumeTrigger(
  req: TriggerRequest,
  jobs: Pick<GenerationJobManagerClass, 'getJob'>,
): Promise<AddonRunTrigger | undefined> {
  const conversationId = (req.body as { conversationId?: unknown } | undefined)?.conversationId;
  if (typeof conversationId !== 'string' || !conversationId || !req.user?.id) return;
  try {
    const job = await readResumeJob(req, conversationId, jobs);
    const user = { id: req.user.id, ...(req.user.tenantId && { tenantId: req.user.tenantId }) };
    return addonTriggerOf(restoreExecutionContext({ user }, job?.metadata), 'continue');
  } catch {
    // The resume host reads the same job and refuses what cannot be resumed.
    return;
  }
}

const current = new AsyncLocalStorage<AddonRunTrigger>();

/**
 * Router middleware that finds the trigger of the run a request belongs to once, before the
 * write guards and admission, and runs the rest of the request under it: the guards, the
 * admission and the note events of the run's cells all see the same trigger. A `/resume`
 * request gets the trigger of the paused run it continues.
 */
export function addonRunScope(jobs: Pick<GenerationJobManagerClass, 'getJob'>): RequestHandler {
  return (req, _res, next) => {
    const request = req as unknown as TriggerRequest;
    const resume = req.path.replace(/\/+$/, '').toLowerCase() === '/resume';
    void (resume ? readResumeTrigger(request, jobs) : Promise.resolve(readAddonRunTrigger(request)))
      .then((trigger) => {
        request._addonRunTrigger = trigger ?? null;
        withAddonRunTrigger(trigger, next);
      })
      .catch(next);
  };
}

/**
 * Runs `fn` with `trigger` as the current run's trigger, so the note events the run raises
 * (its agent's cells) carry it. Without a trigger `fn` runs as it is.
 */
export function withAddonRunTrigger<T>(trigger: AddonRunTrigger | undefined, fn: () => T): T {
  return trigger ? current.run(trigger, fn) : fn();
}

/** The trigger of the run this code belongs to, if a trigger started it. */
export function currentAddonRunTrigger(): AddonRunTrigger | undefined {
  return current.getStore();
}
