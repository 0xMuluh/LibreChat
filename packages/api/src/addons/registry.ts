import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { AuditLog, ITransaction } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { NoteEventListener, NoteEventPayloads } from '~/notes/serviceTypes';
import type { ServerRequest } from '~/types/http';
import type { AddonRunTrigger } from './trigger';
import { currentAddonRunTrigger, readAddonRunTrigger } from './trigger';

export type AddonDecision = { allowed: true } | { allowed: false; reason: string };

/** The writes an add-on's write guard is asked about. */
export type ConversationWriteKind =
  | 'message.create'
  | 'message.edit'
  | 'message.delete'
  | 'message.branch'
  | 'convo.delete'
  | 'convo.fork'
  | 'convo.archive'
  | 'note.revise'
  | 'note.execute'
  | 'note.delete';

export type ConversationWriteGuard = (write: {
  /** Absent for the agent's own cell writes, which reach the note service without a request. */
  req?: ServerRequest;
  userId: string;
  conversationId: string;
  kind: ConversationWriteKind;
  /** Set when a schedule, an event or a channel started the run that writes, not a person. */
  trigger?: AddonRunTrigger;
}) => AddonDecision | Promise<AddonDecision>;

export type RunAdmission = (run: {
  req: ServerRequest;
  userId: string;
  conversationId?: string;
  model?: string;
  endpoint?: string;
  /** Set when a schedule, an event or a channel started the run, not a person. */
  trigger?: AddonRunTrigger;
}) => AddonDecision | Promise<AddonDecision>;

/** Told of each run every admission allowed, before it starts. */
export type RunAdmitted = (run: Parameters<RunAdmission>[0]) => unknown;

export type SignInHandler = (signIn: {
  user: unknown;
  provider: 'saml' | 'openid';
  profile: unknown;
}) => unknown;

export type NoteEventHandler = <E extends keyof NoteEventPayloads>(
  event: E,
  payload: NoteEventPayloads[E],
) => unknown;

type Hook<F> = { name: string; fn: F };

/** What the loaded add-ons registered, each under its add-on's name. */
export const hooks = {
  noteEvents: [] as Hook<NoteEventHandler>[],
  writeGuards: [] as Hook<ConversationWriteGuard>[],
  runAdmissions: [] as Hook<RunAdmission>[],
  runAdmitted: [] as Hook<RunAdmitted>[],
  transactionListeners: [] as Hook<(transaction: ITransaction) => unknown>[],
  auditSinks: [] as Hook<(entry: AuditLog) => unknown>[],
  signInHandlers: [] as Hook<SignInHandler>[],
};

const WRITE_REFUSED = 'This conversation cannot be changed';
const WRITE_UNCHECKED = 'This change could not be checked, so it was not made';
const RUN_REFUSED = 'This run is over the spending limit';

/** Runs one add-on's handler; its error is logged under the add-on's name and goes no further. */
async function call<T>(name: string, hook: string, run: () => T): Promise<Awaited<T> | undefined> {
  try {
    return await run();
  } catch (error) {
    logger.error(`[addons] ${name}: ${hook} failed`, error);
    return undefined;
  }
}

/**
 * Passes a note event to the add-ons. An event raised inside a run a trigger started (the cells
 * its agent writes and runs) carries that `trigger`; one a person raised has none.
 */
export const emitNoteEvent: NoteEventListener = (event, payload) => {
  if (hooks.noteEvents.length === 0) {
    return;
  }
  const trigger = currentAddonRunTrigger();
  const sent = trigger && !('trigger' in payload) ? { ...payload, trigger } : payload;
  for (const { name, fn } of hooks.noteEvents) {
    void call(name, `notes.onEvent(${event})`, () => fn(event, sent));
  }
};

export function notifyTransaction(transaction: ITransaction): void {
  for (const { name, fn } of hooks.transactionListeners) {
    void call(name, 'spend.afterTransaction', () => fn(transaction));
  }
}

export function notifyAuditEntry(entry: AuditLog): void {
  for (const { name, fn } of hooks.auditSinks) {
    void call(name, 'audit sink', () => fn(entry));
  }
}

/** Runs the add-ons' sign-in handlers in order, so group mapping is done before the session. */
export async function runAfterSignIn(signIn: Parameters<SignInHandler>[0]): Promise<void> {
  for (const { name, fn } of hooks.signInHandlers) {
    await call(name, 'auth.afterSignIn', () => fn(signIn));
  }
}

/**
 * Asks the add-ons' write guards in order and returns the first refusal's reason, else null. A
 * guard that throws or answers anything but `{ allowed: true }` refuses, so the guard fails closed.
 */
export async function checkConversationWrite(
  asked: Parameters<ConversationWriteGuard>[0],
): Promise<string | null> {
  const trigger =
    asked.trigger ??
    (asked.req ? readAddonRunTrigger(asked.req) : undefined) ??
    currentAddonRunTrigger();
  const write = trigger ? { ...asked, trigger } : asked;
  for (const { name, fn } of hooks.writeGuards) {
    let decision: AddonDecision;
    try {
      decision = await fn(write);
    } catch (error) {
      logger.error(`[addons] ${name}: write guard failed; the ${write.kind} is refused`, error);
      return WRITE_UNCHECKED;
    }
    if (decision?.allowed !== true) {
      return decision?.reason || WRITE_REFUSED;
    }
  }
  return null;
}

/** Answers 423 and returns true when an add-on refuses this write to the conversation. */
export async function refuseConversationWrite(
  req: ServerRequest,
  res: Response,
  conversationId: string,
  kind: ConversationWriteKind,
): Promise<boolean> {
  const reason = await checkConversationWrite({
    req,
    userId: req.user?.id ?? '',
    conversationId,
    kind,
  });
  if (reason == null) {
    return false;
  }
  res.status(423).json({ error: reason });
  return true;
}

/**
 * {@link refuseConversationWrite} for each conversation `list` names, as each of `kinds`, before
 * anything changes. `list` is called only when an add-on guards writes, so without one the write
 * reads nothing more.
 */
async function refuseEachConversationWrite(
  req: ServerRequest,
  res: Response,
  kinds: ConversationWriteKind[],
  list: () => Promise<string[]>,
): Promise<boolean> {
  if (hooks.writeGuards.length === 0) {
    return false;
  }
  for (const conversationId of await list()) {
    for (const kind of kinds) {
      if (await refuseConversationWrite(req, res, conversationId, kind)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Asks about each conversation a delete removes, subagent threads included, as `convo.delete`
 * and, for its note, `note.delete`. One refusal refuses the whole delete.
 */
export function refuseConversationDelete(
  req: ServerRequest,
  res: Response,
  list: () => Promise<string[]>,
): Promise<boolean> {
  return refuseEachConversationWrite(req, res, ['convo.delete', 'note.delete'], list);
}

/** Route middleware that asks about each conversation a bulk write touches, as `kind`. */
export function guardBulkConversationWrite(
  kind: ConversationWriteKind,
  list: (req: ServerRequest) => Promise<string[]>,
): RequestHandler {
  return (req, res, next) => {
    const request = req as ServerRequest;
    refuseEachConversationWrite(request, res, [kind], () => list(request)).then(
      (refused) => refused || next(),
      next,
    );
  };
}

/**
 * {@link refuseConversationWrite} as route middleware. A request with no existing conversation
 * (no id, or a new chat) has nothing to guard and goes on. A route that checks access only after
 * this passes `owns`, asked only when an add-on guards writes, so a conversation the requester
 * does not own goes on unasked to the core's own answer.
 */
export function guardConversationWrite(
  kind: ConversationWriteKind,
  getConversationId: (req: ServerRequest) => string | undefined,
  owns?: (req: ServerRequest, conversationId: string) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    const request = req as ServerRequest;
    const conversationId = getConversationId(request);
    if (!conversationId || conversationId === Constants.NEW_CONVO) {
      next();
      return;
    }
    refuseEachConversationWrite(request, res, [kind], async () =>
      !owns || (await owns(request, conversationId)) ? [conversationId] : [],
    ).then((refused) => refused || next(), next);
  };
}

type RunFields = Pick<Parameters<RunAdmission>[0], 'conversationId' | 'model' | 'endpoint'>;

/**
 * Answers 402 and returns true when an add-on refuses to start this run. An admission that
 * throws is logged and skipped. The run's fields default to those of a chat request, whose
 * model is that of the agent `buildEndpointOption` loaded; callers pass the fields their
 * request differs in.
 */
export async function refuseRun(
  req: ServerRequest,
  res: Response,
  fields?: Partial<RunFields>,
): Promise<boolean> {
  if (hooks.runAdmissions.length === 0 && hooks.runAdmitted.length === 0) {
    return false;
  }
  const run = {
    req,
    userId: req.user?.id ?? '',
    conversationId: req.body?.conversationId,
    model: (await req.body?.endpointOption?.agent)?.model ?? undefined,
    endpoint: req.body?.endpoint,
    trigger: readAddonRunTrigger(req),
    ...fields,
  };
  for (const { name, fn } of hooks.runAdmissions) {
    const decision = await call(name, 'spend.beforeRun', () => fn(run));
    if (decision?.allowed === false) {
      res.status(402).json({ error: decision.reason || RUN_REFUSED });
      return true;
    }
  }
  for (const { name, fn } of hooks.runAdmitted) {
    await call(name, 'spend.onAdmitted', () => fn(run));
  }
  return false;
}
