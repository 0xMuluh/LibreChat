import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { AuditLog, ITransaction, RecordAuditEntryInput } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { ReportEventListener, ReportEventPayloads } from '~/projects/reportEvents';
import type { NoteEventListener, NoteEventPayloads } from '~/notes/serviceTypes';
import type { AddonRunStarter, AddonRunTrigger } from './trigger';
import type { ServerRequest } from '~/types/http';
import { currentAddonRunStart, currentAddonRunTrigger, readAddonRunTrigger } from './trigger';
import { denyEvent } from '~/agents/triggers/denial';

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
  | 'note.delete'
  /** A conversation copied from a share, continued from a project's chat or imported. */
  | 'convo.create'
  /** A file uploaded to the user's files. */
  | 'file.upload'
  /** A tool called directly on a message (`execute_code`); its output is saved there. */
  | 'tool.call';

export type ConversationWriteGuard = (write: {
  /** Absent for the agent's own cell writes, which reach the note service without a request. */
  req?: ServerRequest;
  userId: string;
  /** Empty for `convo.create` and `file.upload`, which change no existing conversation. */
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
  /**
   * Aborted when the core stops waiting for this admission and has refused the run, so an
   * admission that writes skips its writes once it is aborted. Only admissions receive it.
   */
  signal?: AbortSignal;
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

export type ReportEventHandler = <E extends keyof ReportEventPayloads>(
  event: E,
  payload: ReportEventPayloads[E],
) => unknown;

/** What an add-on tells the notes server about the caller of a tool, beside the user id. */
export type NoteCallerDescriber = (call: {
  userId: string;
  /** Empty for a call made outside a note. */
  conversationId: string;
  tool: string;
  /** `unknown` for a run the core cannot name the start of, which an add-on treats as no person. */
  startedBy: AddonRunStarter;
  /** Set when a schedule, an event or a channel started the run that calls, not a person. */
  trigger?: AddonRunTrigger;
}) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

type Hook<F> = { name: string; fn: F };

/** What the loaded add-ons registered, each under its add-on's name. */
export const hooks = {
  noteEvents: [] as Hook<NoteEventHandler>[],
  callerDescribers: [] as Hook<NoteCallerDescriber>[],
  reportEvents: [] as Hook<ReportEventHandler>[],
  writeGuards: [] as Hook<ConversationWriteGuard>[],
  runAdmissions: [] as Hook<RunAdmission>[],
  runAdmitted: [] as Hook<RunAdmitted>[],
  transactionListeners: [] as Hook<(transaction: ITransaction) => unknown>[],
  auditSinks: [] as Hook<(entry: AuditLog) => unknown>[],
  signInHandlers: [] as Hook<SignInHandler>[],
};

const WRITE_REFUSED = 'This conversation cannot be changed';
const WRITE_UNCHECKED = 'This change could not be checked, so it was not made';
const RUN_REFUSED = 'This run was not allowed';
const RUN_UNCHECKED = 'This run could not be checked, so it was not started. Try again later.';

/** How long an add-on may take over an answer the core waits for before it counts as failed. */
export const ADDON_DECISION_DEADLINE_MS = 10_000;
const TIMED_OUT = Symbol('timed out');

/** What `run` answers, or `TIMED_OUT` after {@link ADDON_DECISION_DEADLINE_MS}. */
async function withinDeadline<T>(
  run: (signal: AbortSignal) => T | Promise<T>,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new AbortController();
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      stopped.abort();
      resolve(TIMED_OUT);
    }, ADDON_DECISION_DEADLINE_MS);
  });
  const answer = Promise.resolve().then(() => run(stopped.signal));
  // An answer that fails after the deadline was already given up; its error goes no further.
  void answer.catch(() => undefined);
  try {
    return await Promise.race([answer, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type AuditRecorder = (input: RecordAuditEntryInput) => Promise<unknown>;

let recordAudit: AuditRecorder | undefined;

/** Where a failed admission or write guard is recorded; the loader passes `recordAuditEntry`. */
export function setAddonAuditRecorder(recorder: AuditRecorder | undefined): void {
  recordAudit = recorder;
}

let missingRequired: readonly string[] = [];

/**
 * The add-ons `OMICSBASE_ADDONS_REQUIRED` names that did not load. While any is missing, every
 * run, conversation write and upload is refused, as if its admission or guard had failed.
 */
export function setMissingRequiredAddons(names: readonly string[]): void {
  missingRequired = names;
}

type DecidingHook = 'spend.beforeRun' | 'write guard';

type Asked = {
  userId: string;
  conversationId?: string;
  /** What a failure refuses: `run`, or the write's kind. */
  refused: string;
  trigger?: AddonRunTrigger;
  tenantId?: string;
};

/**
 * Asks one add-on's admission or write guard. These fail closed: an error, an answer that is
 * neither `{ allowed: true }` nor `{ allowed: false }`, or no answer within
 * {@link ADDON_DECISION_DEADLINE_MS}, is logged and comes back as null, which the caller refuses.
 * The audit entry is written after, so a slow audit log does not hold the refusal.
 */
async function ask(
  name: string,
  hook: DecidingHook,
  decide: (signal: AbortSignal) => AddonDecision | Promise<AddonDecision>,
  asked: Asked,
): Promise<AddonDecision | null> {
  /** Only the error's class is audited, since its text may echo a request. */
  let error = 'no decision';
  try {
    const decision = await withinDeadline(decide);
    if (decision === TIMED_OUT) {
      error = 'timeout';
      logger.error(
        `[addons] ${name}: ${hook} gave no answer in time; the ${asked.refused} is refused`,
      );
    } else if (decision?.allowed === true || decision?.allowed === false) {
      return decision;
    } else {
      logger.error(`[addons] ${name}: ${hook} gave no decision; the ${asked.refused} is refused`);
    }
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.name : 'thrown';
    logger.error(`[addons] ${name}: ${hook} failed; the ${asked.refused} is refused`, thrown);
  }
  void auditHookFailure(name, hook, asked, error);
  return null;
}

/**
 * Records in the core audit log that an add-on's admission or write guard failed, and so refused
 * what it was asked; `error` is the error's class, `no decision` or `timeout`. Never rejects.
 */
async function auditHookFailure(
  name: string,
  hook: DecidingHook,
  { userId, conversationId, refused, trigger, tenantId }: Asked,
  error: string,
): Promise<void> {
  if (!recordAudit) {
    return;
  }
  try {
    await recordAudit({
      action: 'addon.failed',
      outcome: 'denied',
      severity: 'critical',
      actor: { type: 'system', name: `${name} add-on` },
      target: conversationId ? { type: 'note', id: conversationId } : { type: 'run' },
      metadata: {
        addon: name,
        hook,
        refused,
        error,
        userId,
        triggerSource: trigger ? `${trigger.source.type} ${trigger.source.id}` : null,
      },
      ...(tenantId ? { tenantId } : {}),
    });
  } catch (failure) {
    logger.error(`[addons] ${name}: the failed ${hook} could not be audited`, failure);
  }
}

/**
 * Runs one add-on's handler; its error is logged under the add-on's name and goes no further.
 * Admission and the write guard do not use this: there an error refuses.
 */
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

/** Passes a report event to the add-ons. */
export const emitReportEvent: ReportEventListener = (event, payload) => {
  for (const { name, fn } of hooks.reportEvents) {
    void call(name, `reports.onEvent(${event})`, () => fn(event, payload));
  }
};

/**
 * The caller the notes server is told of with a tool call: the user id, which an add-on cannot
 * change, and what the add-ons add to it. One that fails or does not answer in time adds nothing.
 */
export async function describeNoteCaller(
  asked: Pick<Parameters<NoteCallerDescriber>[0], 'userId' | 'conversationId' | 'tool'>,
): Promise<Record<string, unknown>> {
  const made = { ...asked, ...currentAddonRunStart() };
  const added = await Promise.all(
    hooks.callerDescribers.map(({ name, fn }) =>
      call(name, 'notes.describeCaller', async () => {
        const fields = await withinDeadline(() => fn(made));
        if (fields === TIMED_OUT) {
          throw new Error('no answer in time');
        }
        return fields;
      }),
    ),
  );
  return Object.assign({}, ...added, { userId: asked.userId });
}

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
 * guard that fails, as {@link ask} counts it, refuses, so the guard fails closed.
 */
export async function checkConversationWrite(
  asked: Parameters<ConversationWriteGuard>[0],
): Promise<string | null> {
  if (missingRequired.length > 0) {
    return WRITE_UNCHECKED;
  }
  const trigger =
    asked.trigger ??
    (asked.req ? readAddonRunTrigger(asked.req) : undefined) ??
    currentAddonRunTrigger();
  const write = trigger ? { ...asked, trigger } : asked;
  for (const { name, fn } of hooks.writeGuards) {
    const decision = await ask(name, 'write guard', () => fn(write), {
      userId: write.userId,
      conversationId: write.conversationId,
      refused: write.kind,
      trigger: write.trigger,
      tenantId: write.req?.user?.tenantId,
    });
    if (!decision) {
      return WRITE_UNCHECKED;
    }
    if (decision.allowed === false) {
      return decision.reason || WRITE_REFUSED;
    }
  }
  return null;
}

/**
 * Answers 423 and returns true when an add-on refuses this write to the conversation. An event's
 * write that could not be checked is answered as what is tried again.
 */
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
  if (reason === WRITE_UNCHECKED && denyEvent(req, res, reason)) {
    return true;
  }
  // The app's upload code reads `message`, the field of the upload routes' own errors.
  res.status(423).json({ error: reason, ...(kind === 'file.upload' && { message: reason }) });
  return true;
}

/**
 * {@link refuseConversationWrite} for each conversation `list` names, as each of `kinds`, before
 * anything changes. `list` is called only when an add-on guards writes or a required add-on is
 * missing, so otherwise the write reads nothing more.
 */
async function refuseEachConversationWrite(
  req: ServerRequest,
  res: Response,
  kinds: ConversationWriteKind[],
  list: () => Promise<string[]>,
): Promise<boolean> {
  if (hooks.writeGuards.length === 0 && missingRequired.length === 0) {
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

/**
 * Route middleware that asks whether the user may add a conversation or a file, before anything
 * of the request is stored. There is no conversation yet, so the guard is given an empty id.
 */
export function guardNewWrite(kind: 'convo.create' | 'file.upload'): RequestHandler {
  return guardBulkConversationWrite(kind, async () => ['']);
}

type RunFields = Pick<Parameters<RunAdmission>[0], 'conversationId' | 'model' | 'endpoint'>;

/**
 * Asks the add-ons' run admissions in order and returns the first refusal's reason, else null.
 * Admission fails closed: an admission that fails, as {@link ask} counts it (an error, no
 * decision, or no answer in time), refuses the run and is logged and audited. The run's fields
 * default to those of a chat request, whose model is that of the agent `buildEndpointOption`
 * loaded; callers pass the fields their request differs in.
 */
export async function checkRunAdmission(
  req: ServerRequest,
  fields?: Partial<RunFields>,
): Promise<string | null> {
  if (missingRequired.length > 0) {
    return RUN_UNCHECKED;
  }
  if (hooks.runAdmissions.length === 0 && hooks.runAdmitted.length === 0) {
    return null;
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
    const decision = await ask(name, 'spend.beforeRun', (signal) => fn({ ...run, signal }), {
      userId: run.userId,
      conversationId: run.conversationId,
      refused: 'run',
      trigger: run.trigger,
      tenantId: req.user?.tenantId,
    });
    if (!decision) {
      return RUN_UNCHECKED;
    }
    if (decision.allowed === false) {
      return decision.reason || RUN_REFUSED;
    }
  }
  for (const { name, fn } of hooks.runAdmitted) {
    await call(name, 'spend.onAdmitted', () => fn(run));
  }
  return null;
}

/**
 * {@link checkRunAdmission} for a route: answers 402 and returns true when the run is refused. An
 * event's run that could not be checked is answered as what is tried again.
 */
export async function refuseRun(
  req: ServerRequest,
  res: Response,
  fields?: Partial<RunFields>,
): Promise<boolean> {
  const reason = await checkRunAdmission(req, fields);
  if (reason == null) {
    return false;
  }
  if (reason === RUN_UNCHECKED && denyEvent(req, res, reason)) {
    return true;
  }
  res.status(402).json({ error: reason });
  return true;
}
