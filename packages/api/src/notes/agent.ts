import { Types } from 'mongoose';
import { logger } from '@librechat/data-schemas';
import { inferMimeType, engineRunFile, ENGINE_RUN_FILE_URL } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  Cell,
  Revision,
  Execution,
  Event,
  Artifact,
  Status,
  NoteEngineResult,
} from './contracts';
import type { NoteDependencies, NoteEventListener } from './serviceTypes';
import type { EngineRunner } from './runner';
import { multipleTestingNote } from './multipleTesting';
import { endingMessage, languageName } from './runner';
import { createEventStore } from './events';
import { cellLanguage } from './mcp';
import { NoteError } from './errors';
export type { NoteEngineResult } from './contracts';

function decodePath(path: string | null): string | null {
  try {
    return path == null ? null : decodeURIComponent(path);
  } catch {
    return null;
  }
}

/** One line for the agent naming the files the run wrote, which the page offers for download. */
function savedFilesLine(result: NoteEngineResult): string {
  const names = (result.files || []).map((file) => file.path).filter(Boolean);
  if (names.length === 0) {
    return '';
  }
  const more = result.files_truncated ? ', and more' : '';
  return `\n\nFiles written (offered for download under the cell): ${names.join(', ')}${more}`;
}

const MARKDOWN_LINK = /!?\[[^\]]*\]\(\s*<?([^\s()<>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const ENGINE_RUN_FILE_URLS = new RegExp(ENGINE_RUN_FILE_URL.source, 'g');

/**
 * The engine's markdown shows each plot as an image at the engine's URL, which readers cannot
 * open; a model that copies it into its reply leaves a broken link. The agent gets a label
 * instead, since the cell shows its plots and tables itself.
 */
export function labelEngineFiles(markdown: string): string {
  const plots = new Map<string, number>();
  const label = (url: string) => {
    const found = engineRunFile(url);
    if (found?.kind === 'table') {
      return `Table: ${found.file} (shown under the cell)`;
    }
    if (found?.kind === 'widget') {
      return 'Interactive figure (shown under the cell)';
    }
    if (!plots.has(url)) {
      plots.set(url, plots.size + 1);
    }
    return `Plot ${plots.get(url)} (shown under the cell)`;
  };
  return markdown
    .replace(MARKDOWN_LINK, (link, url: string) => (engineRunFile(url) ? label(url) : link))
    .replace(ENGINE_RUN_FILE_URLS, label);
}

/** Whether a path relative to a note's folder stays inside it once joined to the folder's URL. */
export function isInsideNote(path: string): boolean {
  return !path.startsWith('/') && !path.split('/').includes('..');
}

export function buildNoteArtifacts(
  execution: Pick<Execution, 'conversationId' | 'user'> & { _id: Types.ObjectId },
  result: NoteEngineResult,
): Artifact[] {
  const base = {
    executionId: execution._id,
    conversationId: execution.conversationId,
    user: execution.user,
  };
  const runDir = result.engine_run_dir || result.run_dir;
  const marker = `/projects/${execution.conversationId}/`;
  const relative = (url?: string) => {
    const index = url?.indexOf(marker) ?? -1;
    return index < 0 ? null : url!.slice(index + marker.length);
  };
  const artifacts: Artifact[] = [];
  if (result.stdout != null) {
    artifacts.push({
      ...base,
      artifactType: 'console',
      relativePath: runDir ? `${runDir}/console.txt` : 'console',
      mimeType: 'text/plain',
      byteSize: Buffer.byteLength(result.stdout, 'utf8'),
    });
  }
  for (const url of result.plots || []) {
    const path = relative(url);
    if (path) {
      artifacts.push({
        ...base,
        artifactType: 'plot',
        relativePath: path,
        mimeType: 'image/png',
        byteSize: 0,
      });
    }
  }
  for (const widget of result.widgets || []) {
    const path =
      relative(widget.url) || (runDir && widget.file ? `${runDir}/widgets/${widget.file}` : null);
    if (path) {
      artifacts.push({
        ...base,
        artifactType: 'widget',
        relativePath: path,
        mimeType: 'text/html',
        byteSize: Number.isFinite(widget.bytes) ? Number(widget.bytes) : 0,
      });
    }
  }
  for (const table of result.tables || []) {
    const path =
      relative(table.url) || (runDir && table.file ? `${runDir}/tables/${table.file}` : null);
    if (path) {
      artifacts.push({
        ...base,
        artifactType: 'table',
        relativePath: path,
        mimeType: 'text/csv',
        byteSize: 0,
        previewMarkdown: table.markdown || null,
        rows: table.rows ?? null,
        cols: table.cols ?? null,
      });
    }
  }
  const registered = new Set(artifacts.map((artifact) => artifact.relativePath));
  for (const file of result.files || []) {
    // `path` is the raw name; `url` is percent-encoded, and the content route encodes once.
    const path = file.path || decodePath(relative(file.url));
    // Paths stay inside the note folder: the content route joins them to its URL.
    if (!path || !isInsideNote(path) || registered.has(path)) {
      continue;
    }
    registered.add(path);
    artifacts.push({
      ...base,
      artifactType: 'file',
      relativePath: path,
      mimeType: inferMimeType(path, '') || 'application/octet-stream',
      byteSize: Number.isFinite(file.bytes) ? Number(file.bytes) : 0,
      modifiedAt: Number.isFinite(file.mtime_ns) ? new Date(Number(file.mtime_ns) / 1e6) : null,
    });
  }
  return artifacts;
}

interface AgentCellIds {
  cellId: string;
  revisionId: string;
  executionId: string;
  /** The language the revision was saved in. */
  language: string;
}
interface AgentLifecycle {
  start(
    conversationId: string,
    user: string,
    content: string,
    timeoutSeconds?: number,
    targetCellId?: string,
    /** Key the page already computes for the cell's card, so the card finds the run. */
    blockKey?: string,
    /** The agent's account of the analysis choices in the code. */
    choices?: string,
    /** The code's language; the cell's current one, or R for a new cell, when not given. */
    language?: string,
  ): Promise<AgentCellIds>;
  /** Saves the result; `ending` is what a cancelled or timed-out cell says. */
  finish(
    conversationId: string,
    executionId: string,
    result: NoteEngineResult,
  ): Promise<{ status: Status; ending?: string }>;
}

export function createNoteAgentLifecycle(
  models: {
    NoteCell: Model<Cell>;
    NoteCellRevision: Model<Revision>;
    NoteCellExecution: Model<Execution>;
    NoteExecutionArtifact: Model<Artifact>;
    NoteExecutionEvent: Model<Event>;
  },
  onEvent?: NoteEventListener,
): AgentLifecycle {
  const { appendEvent } = createEventStore(models);
  return {
    async start(
      conversationId: string,
      user: string,
      content: string,
      timeoutSeconds = 600,
      targetCellId?: string,
      blockKey?: string,
      choices?: string,
      language?: string,
    ): Promise<AgentCellIds> {
      // Checked before anything is saved: a language outside notes.languages saves no cell.
      const requestedLanguage = cellLanguage(language);
      let previousLanguage: string | undefined;
      let cellId: Types.ObjectId;
      let revisionNumber = 1;
      let attemptNumber = 1;

      if (targetCellId && Types.ObjectId.isValid(targetCellId)) {
        const existingCell = await models.NoteCell.findOne({
          _id: new Types.ObjectId(targetCellId),
          conversationId,
        });
        if (existingCell) {
          cellId = existingCell._id as Types.ObjectId;
          const lastRevision = await models.NoteCellRevision.findOne({ cellId }).sort({
            revision: -1,
          });
          if (lastRevision && typeof lastRevision.revision === 'number') {
            revisionNumber = lastRevision.revision + 1;
          }
          previousLanguage = lastRevision?.language;
          const lastExecution = await models.NoteCellExecution.findOne({ cellId }).sort({
            attempt: -1,
          });
          if (lastExecution && typeof lastExecution.attempt === 'number') {
            attemptNumber = lastExecution.attempt + 1;
          }
        } else {
          cellId = new Types.ObjectId();
        }
      } else {
        cellId = new Types.ObjectId();
      }

      const savedLanguage = requestedLanguage || previousLanguage || 'r';
      const revisionId = new Types.ObjectId();
      const executionId = new Types.ObjectId();
      const savedChoices = choices?.trim() || null;
      const revision = await models.NoteCellRevision.create({
        _id: revisionId,
        cellId,
        conversationId,
        user,
        revision: revisionNumber,
        language: savedLanguage,
        content,
        choices: savedChoices,
      });
      await models.NoteCellExecution.create({
        _id: executionId,
        cellId,
        revisionId,
        conversationId,
        user,
        status: 'running',
        attempt: attemptNumber,
        choices: savedChoices,
        timeoutSeconds,
        startedAt: new Date(),
      });
      const { upsertedCount } = await models.NoteCell.updateOne(
        { _id: cellId },
        {
          $set: {
            conversationId,
            user,
            latestRevisionId: revisionId,
            latestExecutionId: executionId,
            ...(blockKey ? { blockKey } : {}),
          },
        },
        { upsert: true },
      );
      await appendEvent(executionId, conversationId, 'running', 'running');
      const cell = {
        conversationId,
        userId: user,
        cellId: String(cellId),
        language: revision.language,
      };
      if (upsertedCount) {
        onEvent?.('note.cell.created', cell);
      } else {
        onEvent?.('note.cell.revised', { ...cell, revisionId: String(revisionId) });
      }
      onEvent?.('note.cell.executed', { ...cell, executionId: String(executionId) });
      return {
        cellId: String(cellId),
        revisionId: String(revisionId),
        executionId: String(executionId),
        language: savedLanguage,
      };
    },
    async finish(
      conversationId: string,
      executionId: string,
      result: NoteEngineResult,
    ): Promise<{ status: Status; ending?: string }> {
      const execution = await models.NoteCellExecution.findOne({
        _id: executionId,
        conversationId,
      });
      if (!execution) {
        throw Object.assign(new Error('Execution not found'), { status: 404 });
      }
      if (execution.status !== 'running' && execution.status !== 'queued') {
        return { status: execution.status };
      }
      // A cancel the user asked for stands even when the engine's result arrives after it.
      let status: Status = 'completed';
      let error = result.error || null;
      let ending: string | undefined;
      if (result.cancelled || execution.cancelRequested) {
        status = 'cancelled';
      } else if (result.timed_out) {
        status = 'timed_out';
      } else if (result.success === false) {
        status = 'failed';
        error = result.error || 'Execution failed';
      }
      if (status === 'cancelled' || status === 'timed_out') {
        const revision = await models.NoteCellRevision.findById(execution.revisionId)
          .select('language')
          .lean();
        ending = endingMessage(status, result, {
          started: execution.rStartedAt != null,
          language: revision?.language || 'r',
          timeoutSeconds: execution.timeoutSeconds,
        });
        error = ending;
      }
      // Keep the execution non-terminal until its artifact rows exist. The page stops
      // polling as soon as it sees a terminal status, so saving that status first would
      // show a finished cell without its plots.
      const artifacts = buildNoteArtifacts(execution, result);
      if (artifacts.length) {
        await models.NoteExecutionArtifact.insertMany(artifacts);
      }
      await models.NoteCellExecution.updateOne(
        { _id: execution._id },
        {
          $set: {
            status,
            finishedAt: new Date(),
            // A stopped run keeps the console text the user watched; the engine's own answer
            // then holds only its notice. Without a result (interrupted, safety stop) it stays too.
            stdout:
              (status === 'cancelled' || status === 'timed_out') && execution.stdout
                ? execution.stdout
                : (result.stdout ?? execution.stdout ?? ''),
            markdown: result.markdown || '',
            error,
            engineCellId: result.cell_id || null,
            engineRunDir: result.engine_run_dir || result.run_dir || null,
            bookRefs: result.book_refs ?? null,
            filesTruncated: result.files_truncated === true,
          },
        },
      );
      await appendEvent(execution._id, conversationId, status, status, { error });
      onEvent?.('note.execution.finished', {
        conversationId,
        userId: execution.user,
        cellId: String(execution.cellId),
        executionId,
        status,
        files: artifacts
          .filter((artifact) => artifact.artifactType === 'file')
          .map((artifact) => artifact.relativePath),
      });
      return { status, ending };
    },
  };
}

/**
 * The owner of the note an agent's request is for. A conversation not saved yet is taken as the
 * requester's; another user's note is refused.
 */
export async function agentNoteOwner(
  resolveUser: (conversationId: string) => Promise<string | null>,
  conversationId: string,
  userId?: string,
): Promise<string> {
  const requester = userId?.trim() || null;
  const owner = conversationId ? ((await resolveUser(conversationId)) ?? requester) : null;
  if (!owner || (requester && requester !== owner)) {
    throw new NoteError('the note was not found', 404);
  }
  return owner;
}

/** Runs one cell the agent wrote and returns what the agent reads. */
export type AgentCellRunner = (input: {
  conversationId: string;
  code: string;
  /** The agent's account of the analysis choices in the code, shown by the cell's Explain. */
  choices?: string;
  /** One of `notes.languages`; the cell's current one, or R for a new cell, when not given. */
  language?: string;
  cellId?: string;
  /** Id of the agent's tool call; the page keys the cell's card on it. */
  toolCallId?: string;
  /** The reply's abort signal: Stop cancels the cell on the engine. */
  signal?: AbortSignal;
  /**
   * The user whose reply asks for the cell. A new note's conversation is saved while the model's
   * first answer is on its way, and a fast model can ask for a cell before that save. A cell asked
   * for in a conversation not saved yet is kept under this user; in another user's it is refused.
   */
  userId?: string;
}) => Promise<string>;

/** As long as the engine lets a cell run. */
const AGENT_CELL_TIMEOUT_SECONDS = 600;

/**
 * Runs a cell the agent wrote: saves it, runs it on the engine and saves the result. The
 * engine never calls back, so it can run on another machine. Returns what the agent reads.
 */
export function createAgentCellRunner(deps: {
  lifecycle: AgentLifecycle;
  resolveUser: (conversationId: string) => Promise<string | null>;
  bridgeConversationFiles: (conversationId: string, userId: string) => Promise<void>;
  engine: EngineRunner;
  cancelExecution: (
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
  ) => Promise<unknown>;
  /** Registers the run as followed by this server, so the restart check leaves it alone. */
  track?: (executionId: string, job: Promise<unknown>) => void;
  checkWrite?: NoteDependencies['checkWrite'];
}): AgentCellRunner {
  async function runSavedCell(
    ids: AgentCellIds,
    user: string,
    conversationId: string,
    code: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const language = languageName(ids.language);
    // Stop takes the same path as the cell's Cancel button; the engine then answers "cancelled".
    const cancel = () => {
      deps
        .cancelExecution(conversationId, user, ids.cellId, ids.executionId)
        .catch((error) =>
          logger.warn(`[NoteCells] agent cell cancel failed: ${(error as Error).message}`),
        );
    };
    if (signal?.aborted) {
      cancel();
    } else {
      signal?.addEventListener('abort', cancel, { once: true });
    }

    let result: NoteEngineResult;
    try {
      await deps.engine.setPhase(ids.executionId, conversationId, 'preparing_files');
      await deps.bridgeConversationFiles(conversationId, user).catch((error) => {
        throw new Error(
          `the note's files could not be copied, so ${language} was not executed: ${(error as Error).message}`,
        );
      });
      result = await deps.engine.run({
        executionId: ids.executionId,
        conversationId,
        code,
        language: ids.language,
        userId: user,
        timeoutSeconds: AGENT_CELL_TIMEOUT_SECONDS,
      });
    } catch (error) {
      const message = (error as Error).message;
      result = { success: false, error: message, markdown: `Execution failed: ${message}` };
    } finally {
      signal?.removeEventListener('abort', cancel);
    }

    let status: Status;
    let ending: string | undefined;
    let warning = '';
    try {
      ({ status, ending } = await deps.lifecycle.finish(conversationId, ids.executionId, result));
    } catch (error) {
      const message = (error as Error).message;
      warning = `\n\nResult could not be saved: ${message}. ${language} has already run; do not rerun automatically.`;
      // Close the cell with a small result so it is never left running.
      ({ status } = await deps.lifecycle
        .finish(conversationId, ids.executionId, {
          success: false,
          error: `The result could not be saved: ${message}`,
          markdown: `${language} ran, but its result could not be saved: ${message}`,
          cell_id: result.cell_id,
          engine_run_dir: result.engine_run_dir,
        })
        .catch(() => ({ status: 'failed' as Status })));
    }
    const check =
      status === 'completed'
        ? multipleTestingNote(code, `${result.markdown ?? ''}\n${result.stdout ?? ''}`)
        : '';
    // The saved language, for the Quarto export; an R cell's text stays as before.
    const languageTag = ids.language === 'r' ? '' : ` language=${ids.language}`;
    const output = [ending, labelEngineFiles(result.markdown ?? '')].filter(Boolean).join('\n\n');
    return (
      `<!-- noteCell cellId=${ids.cellId} executionId=${ids.executionId}${languageTag} status=${status} -->\n` +
      `[cell_id: "${ids.cellId}"]\n${output}` +
      `${savedFilesLine(result)}${warning}${check}`
    );
  }

  return async function runAgentCell({
    conversationId,
    code,
    choices,
    language,
    cellId,
    toolCallId,
    signal,
    userId,
  }) {
    let ids: AgentCellIds;
    let user: string;
    try {
      user = await agentNoteOwner(deps.resolveUser, conversationId, userId);
      // The agent saves code into the note and runs it, so both writes are asked about.
      for (const kind of ['note.revise', 'note.execute'] as const) {
        const refusal = await deps.checkWrite?.({ userId: user, conversationId, kind });
        if (refusal) {
          throw new Error(refusal);
        }
      }
      ids = await deps.lifecycle.start(
        conversationId,
        user,
        code,
        AGENT_CELL_TIMEOUT_SECONDS,
        cellId?.trim() || undefined,
        toolCallId ? `tool-${toolCallId}` : undefined,
        choices,
        language,
      );
    } catch (error) {
      return `Could not save the code cell; it was not executed: ${(error as Error).message}`;
    }
    const job = runSavedCell(ids, user, conversationId, code, signal);
    deps.track?.(ids.executionId, job);
    return job;
  };
}
