import type { RequestHandler } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { AddonRunStart, TriggerRequest } from './trigger';
import { addonStartOf, readAddonRunStart, withAddonRunStart } from './trigger';
import { restoreExecutionContext } from '~/agents/authority/context';
import { readResumeJob } from '~/schedules/resume';

/**
 * How the paused run a `/resume` request continues was started, from its saved job: the
 * owner's approval arrives on their own session, which names no trigger. A job that cannot be
 * read, or is not the requester's, says nothing of who started it.
 */
async function readResumeStart(
  req: TriggerRequest,
  jobs: Pick<GenerationJobManagerClass, 'getJob'>,
): Promise<AddonRunStart> {
  const conversationId = (req.body as { conversationId?: unknown } | undefined)?.conversationId;
  const userId = req.user?.id;
  if (typeof conversationId !== 'string' || !conversationId || !userId) {
    return { startedBy: 'unknown' };
  }
  try {
    const job = await readResumeJob(req, conversationId, jobs);
    const user = { id: userId, ...(req.user?.tenantId && { tenantId: req.user.tenantId }) };
    const context = restoreExecutionContext({ user }, job?.metadata);
    if (context) return addonStartOf(context, 'continue');
    return job?.metadata?.userId === userId ? readAddonRunStart(req) : { startedBy: 'unknown' };
  } catch {
    // The resume host reads the same job and refuses what cannot be resumed.
    return { startedBy: 'unknown' };
  }
}

/**
 * Router middleware that finds how the run a request belongs to was started once, before the
 * write guards and admission, and runs the rest of the request under it: the guards, the
 * admission, the note events of the run's cells and the calls of its tools all see the same
 * trigger. A `/resume` request gets the start of the paused run it continues.
 */
export function addonRunScope(jobs: Pick<GenerationJobManagerClass, 'getJob'>): RequestHandler {
  return (req, _res, next) => {
    const request = req as unknown as TriggerRequest;
    const resume = req.path.replace(/\/+$/, '').toLowerCase() === '/resume';
    void (resume ? readResumeStart(request, jobs) : Promise.resolve(readAddonRunStart(request)))
      .then((start) => {
        request._addonRunTrigger = start.trigger ?? null;
        withAddonRunStart(start, next);
      })
      .catch(next);
  };
}
