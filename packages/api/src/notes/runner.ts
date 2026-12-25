import { logger } from '@librechat/data-schemas';
import type { NoteEngineResult, NoteEngineStatus, Phase } from './contracts';
import type { NoteDependencies } from './serviceTypes';
import type { createEventStore } from './events';
import { errorMessage } from './errors';

export const POLL_INTERVAL_MS = 1500;
/** Time the engine gets, past a cell's limit, to stop R or to read the cell's results. */
const SAFETY_MARGIN_SECONDS = 300;
/**
 * The longest a cell waits for R to begin it. The cells before it in the note may each take their
 * full time, so this only closes a cell the engine never gets to.
 */
export const WAIT_LIMIT_SECONDS: number = 6 * 60 * 60;
/** Console text kept on the record while the cell runs (the newest part). */
const STDOUT_CAP = 1_000_000;
/** Status requests that may fail in a row (about a minute, e.g. an engine rollout). */
const MAX_POLL_FAILURES = 40;
/** Failed status requests in a row after which the cell says the engine is not answering. */
const POLL_FAILURES_BEFORE_NOTICE = 3;

export const INTERRUPTED_MESSAGE = 'Interrupted by a server restart. Run the cell again.';

/** A cell's language as a sentence names it: R, Python. */
export function languageName(language: string): string {
  return language.charAt(0).toUpperCase() + language.slice(1);
}

/** What a stopped cell says, on the page and to the agent. */
export function endingMessage(
  status: 'cancelled' | 'timed_out',
  result: NoteEngineResult,
  /** `started`: whether R, or the cell's own language, had begun the cell. */
  run: { started: boolean; language: string; timeoutSeconds: number },
): string {
  const name = languageName(run.language);
  let left = 'The cell did not run.';
  if (run.started) {
    // An interrupted cell may have changed an object only in part, so it asks for a check.
    left = result.session_kept
      ? 'Objects from earlier cells are still there. Check any objects this cell was changing.'
      : `${name} was restarted, so objects made since the session was last saved are gone. Run the earlier cells again to recreate them.`;
  }
  if (status === 'timed_out') {
    const seconds = Math.max(0, Math.round(result.stopped_after_seconds ?? run.timeoutSeconds));
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    return `${run.started ? `Stopped after ${clock}` : (result.error ?? 'Timed out')}. ${left}`;
  }
  if (result.success || result.done) {
    return `Cancelled, but ${name} had already finished the cell, so nothing was lost.`;
  }
  if (result.cancelled || result.timed_out || result.interrupted) {
    return `Cancelled. ${left}`;
  }
  return result.error ? `Cancelled. ${result.error}` : 'Cancelled.';
}

/** Seconds of running after which LibreChat stops waiting for the engine and cancels the run. */
export function safetyStopSeconds(timeoutSeconds: number): number {
  return timeoutSeconds + SAFETY_MARGIN_SECONDS;
}

/** Engine times are ISO strings or seconds since the epoch. */
function toDate(value?: string | number | null): Date | null {
  if (value == null) {
    return null;
  }
  return new Date(typeof value === 'number' ? value * 1000 : value);
}

interface RunInput {
  executionId: string;
  conversationId: string;
  timeoutSeconds: number;
}

interface StartInput extends RunInput {
  code: string;
  language: string;
  userId: string;
}

export interface EngineRunner {
  /** Saves the phase on the record and appends its event; the one place phases are written. */
  setPhase(
    executionId: string,
    conversationId: string,
    phase: Phase,
    phaseStartedAt?: Date,
  ): Promise<void>;
  /** Starts the cell on the engine and follows it to its result. */
  run(input: StartInput): Promise<NoteEngineResult>;
  /** Follows a run the engine was already given (after a restart of this server). */
  resume(input: RunInput): Promise<NoteEngineResult>;
}

/**
 * Follows a cell on the engine: asks its status every 1.5 s, copies phase and console
 * text into the record and returns the result. Used for cells the user runs and for
 * cells the agent runs.
 */
export function createEngineRunner(
  deps: Pick<
    NoteDependencies,
    | 'models'
    | 'startExecution'
    | 'getExecutionStatus'
    | 'signalCancel'
    | 'pollSleep'
    | 'engineUnreachableError'
  >,
  appendEvent: ReturnType<typeof createEventStore>['appendEvent'],
): EngineRunner {
  const { NoteCellExecution } = deps.models;
  const sleep =
    deps.pollSleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function setPhase(
    executionId: string,
    conversationId: string,
    phase: Phase,
    phaseStartedAt: Date = new Date(),
  ) {
    await NoteCellExecution.updateOne({ _id: executionId }, { $set: { phase, phaseStartedAt } });
    await appendEvent(executionId, conversationId, 'phase', 'running', { phase, phaseStartedAt });
  }

  async function cancelRequested(executionId: string) {
    const record = await NoteCellExecution.findById(executionId).select('cancelRequested').lean();
    return !!record?.cancelRequested;
  }

  async function cancelOnEngine(conversationId: string, executionId: string) {
    try {
      await deps.signalCancel(conversationId, executionId);
    } catch (err) {
      logger.warn(`[NoteCells] engine cancel signal failed: ${errorMessage(err)}`);
    }
  }

  function interruptedResult(): NoteEngineResult {
    return {
      success: false,
      interrupted: true,
      error: INTERRUPTED_MESSAGE,
      markdown: INTERRUPTED_MESSAGE,
    };
  }

  async function poll(
    { executionId, conversationId, timeoutSeconds }: RunInput,
    startPhase: Phase | null,
  ): Promise<NoteEngineResult> {
    // Counts the wait, and from when R begins the cell the time it runs.
    let since = Date.now();
    let phase = startPhase;
    let offset = 0;
    let stdout = '';
    let rStartedAt: Date | null = null;
    let failures = 0;

    while (true) {
      let status: NoteEngineStatus | null | undefined;
      try {
        status = await deps.getExecutionStatus({ threadId: conversationId, executionId, offset });
        failures = 0;
      } catch (err) {
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) {
          throw deps.engineUnreachableError?.(err) ?? err;
        }
        // The engine's next answer carries its own phase, which replaces this one.
        if (failures === POLL_FAILURES_BEFORE_NOTICE) {
          phase = 'engine_not_answering';
          await setPhase(executionId, conversationId, phase);
        }
      }

      if (status === null) {
        await setPhase(executionId, conversationId, 'interrupted');
        return interruptedResult();
      }
      if (status) {
        if (status.phase && status.phase !== phase) {
          phase = status.phase;
          await setPhase(
            executionId,
            conversationId,
            phase,
            toDate(status.phase_started_at) ?? undefined,
          );
        }
        const patch: { rStartedAt?: Date; stdout?: string } = {};
        if (!rStartedAt && status.started_at != null) {
          rStartedAt = toDate(status.started_at);
          since = Date.now();
          patch.rStartedAt = rStartedAt!;
        }
        if (status.output) {
          stdout = (stdout + status.output).slice(-STDOUT_CAP);
          patch.stdout = stdout;
        }
        offset = status.next_offset ?? offset;
        if (patch.rStartedAt || patch.stdout != null) {
          await NoteCellExecution.updateOne({ _id: executionId }, { $set: patch });
        }
        if (status.phase === 'interrupted') {
          return interruptedResult();
        }
        if (status.done) {
          return status.result ?? { success: false, error: 'The engine returned no result' };
        }
        // The cancel route signals the engine once, best-effort; repeat it until the engine has it.
        if (!status.cancel_requested && (await cancelRequested(executionId))) {
          await cancelOnEngine(conversationId, executionId);
        }
      }

      const seconds = (Date.now() - since) / 1000;
      if (seconds >= (rStartedAt ? safetyStopSeconds(timeoutSeconds) : WAIT_LIMIT_SECONDS)) {
        await cancelOnEngine(conversationId, executionId);
        return {
          success: false,
          timed_out: true,
          ...(rStartedAt
            ? { stopped_after_seconds: seconds }
            : { error: `Stopped after waiting ${WAIT_LIMIT_SECONDS / 3600} hours` }),
        };
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function run(input: StartInput): Promise<NoteEngineResult> {
    // Cancelled while its files were being copied: the engine has not seen the run yet.
    if (await cancelRequested(input.executionId)) {
      return { success: false, cancelled: true };
    }
    const started = await deps.startExecution({
      code: input.code,
      language: input.language,
      threadId: input.conversationId,
      executionId: input.executionId,
      timeoutSeconds: input.timeoutSeconds,
      userId: input.userId,
    });
    if (started?.phase) {
      await setPhase(input.executionId, input.conversationId, started.phase);
    }
    return poll(input, started?.phase ?? null);
  }

  async function resume(input: RunInput): Promise<NoteEngineResult> {
    const record = await NoteCellExecution.findById(input.executionId).select('phase').lean();
    return poll(input, record?.phase ?? null);
  }

  return { setPhase, run, resume };
}
