import { pipeline, Transform } from 'stream';
import { logger } from '@librechat/data-schemas';
import type { Readable } from 'stream';
import type { SerializedExecution, SerializedArtifact } from './serialization';
import type { NoteDependencies, ExecutionInput } from './serviceTypes';
import type { createExecutionWorker } from './worker';
import type { createEventStore } from './events';
import type { Artifact } from './contracts';
import { toId, serializeExecution, serializeArtifact } from './serialization';
import { errorMessage, NoteError } from './errors';
import { TERMINAL } from './constants';

/** An artifact's bytes: held in memory, or streamed for a file the run wrote. */
export type ArtifactContent = { contentType: string; artifact: SerializedArtifact } & (
  | { buffer: Buffer }
  | { stream: Readable; contentLength?: string | null }
);

/**
 * The largest interactive page passed on, as the engine keeps none larger. Every reader's
 * browser asks for a cell's pages when the note opens, so a page a later cell made huge is
 * refused rather than streamed to all of them.
 */
const MAX_WIDGET_BYTES = 25_000_000;

/** Ends a stream with an error once more than `max` bytes have passed through it. */
function capped(stream: Readable, max: number): Readable {
  let seen = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      done(seen > max ? new NoteError('Interactive output too large', 413) : null, chunk);
    },
  });
  // A failure on either side ends both, so the reader's request never hangs.
  pipeline(stream, limit, () => {});
  return limit;
}

/** A run this young is still being handed to its job; older ones without a job were orphaned. */
const RECONCILE_GRACE_MS = 5000;
export interface ExecutionStore {
  executeCell(input: ExecutionInput): Promise<SerializedExecution>;
  getExecution(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
  ): Promise<SerializedExecution & { artifacts: SerializedArtifact[]; code: string | null }>;
  listExecutions(
    conversationId: string,
    userId: string,
    cellId: string,
  ): Promise<SerializedExecution[]>;
  cancelExecution(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
  ): Promise<SerializedExecution>;
  getArtifactContent(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
    artifactId: string,
  ): Promise<ArtifactContent>;
}
/**
 * Whether the file now at a run's path is not the one the run saved: a file artifact keeps
 * its size and the engine's modification time (to the second, as Last-Modified gives it).
 * Artifacts saved before runs recorded the time cannot tell.
 */
function replacedSinceRun(
  artifact: Pick<Artifact, 'byteSize' | 'modifiedAt'>,
  contentLength?: string | null,
  lastModified?: string | null,
): boolean {
  if (!artifact.modifiedAt) {
    return false;
  }
  if (contentLength != null && Number(contentLength) !== artifact.byteSize) {
    return true;
  }
  const served = lastModified ? Date.parse(lastModified) : NaN;
  const saved = new Date(artifact.modifiedAt).getTime();
  return Number.isFinite(served) && Math.floor(served / 1000) !== Math.floor(saved / 1000);
}

export function createExecutionStore(
  deps: NoteDependencies,
  appendEvent: ReturnType<typeof createEventStore>['appendEvent'],
  enqueueExecution: ReturnType<typeof createExecutionWorker>['enqueueExecution'],
  resumeExecution: ReturnType<typeof createExecutionWorker>['resumeExecution'],
): ExecutionStore {
  const { NoteCell, NoteCellRevision, NoteCellExecution, NoteExecutionArtifact } = deps.models;
  const { fetchArtifactFromEngine, streamArtifactFromEngine, signalCancel } = deps;
  async function executeCell({
    conversationId,
    userId,
    cellId,
    revisionId = null,
    timeoutSeconds = 600,
  }: ExecutionInput) {
    const cell = await NoteCell.findOne({ _id: cellId, conversationId, user: userId });
    if (!cell) {
      throw new NoteError('Cell not found', 404);
    }

    const revId = revisionId || cell.latestRevisionId;
    if (!revId) {
      throw new NoteError('No saved revision; save before run', 400);
    }

    const revision = await NoteCellRevision.findOne({ _id: revId, cellId: cell._id });
    if (!revision) {
      throw new NoteError('Revision not found', 404);
    }

    const attempt = (await NoteCellExecution.countDocuments({ cellId: cell._id })) + 1;

    const execution = await NoteCellExecution.create({
      cellId: cell._id,
      revisionId: revision._id,
      conversationId,
      user: userId,
      attempt,
      status: 'queued',
      choices: revision.choices ?? null,
      timeoutSeconds,
    });

    cell.latestExecutionId = execution._id;
    await cell.save();
    await appendEvent(execution._id, conversationId, 'queued', 'queued');
    deps.onEvent?.('note.cell.executed', {
      conversationId,
      userId,
      cellId: String(cell._id),
      executionId: String(execution._id),
      language: revision.language,
    });
    enqueueExecution(execution._id);

    return serializeExecution(execution);
  }

  async function getExecution(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
  ) {
    const execution = await NoteCellExecution.findOne({
      _id: executionId,
      cellId,
      conversationId,
      user: userId,
    });
    if (!execution) {
      throw new NoteError('Execution not found', 404);
    }
    // After a server restart nothing follows the run: pick it up again (no-op while a job
    // follows it). The page keeps asking, so it sees the outcome on a later request.
    if (
      !TERMINAL.has(execution.status) &&
      execution.createdAt &&
      Date.now() - execution.createdAt.getTime() > RECONCILE_GRACE_MS
    ) {
      resumeExecution(execution._id);
    }
    const [artifacts, revision] = await Promise.all([
      NoteExecutionArtifact.find({ executionId: execution._id }),
      NoteCellRevision.findOne({ _id: execution.revisionId, cellId: execution.cellId }),
    ]);
    return {
      ...serializeExecution(execution),
      // The code this run ran, which an earlier run no longer shares with the cell.
      code: revision?.content ?? null,
      artifacts: artifacts.map(serializeArtifact),
    };
  }

  async function listExecutions(conversationId: string, userId: string, cellId: string) {
    const executions = await NoteCellExecution.find({
      cellId,
      conversationId,
      user: userId,
    })
      .sort({ createdAt: -1 })
      .limit(50);
    return executions.map((e) => serializeExecution(e));
  }

  async function cancelExecution(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
  ) {
    const execution = await NoteCellExecution.findOne({
      _id: executionId,
      cellId,
      conversationId,
      user: userId,
    });
    if (!execution) {
      throw new NoteError('Execution not found', 404);
    }
    if (TERMINAL.has(execution.status)) {
      return serializeExecution(execution);
    }
    execution.cancelRequested = true;
    await execution.save();
    await appendEvent(execution._id, conversationId, 'cancel_requested', execution.status);

    // Signal NoteKernel cancel flag (best-effort)
    try {
      await signalCancel(conversationId, toId(execution._id));
    } catch (err) {
      logger.warn(`[NoteCells] engine cancel signal failed: ${errorMessage(err)}`);
    }

    return serializeExecution(execution);
  }

  async function getArtifactContent(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
    artifactId: string,
  ): Promise<ArtifactContent> {
    const execution = await NoteCellExecution.findOne({
      _id: executionId,
      cellId,
      conversationId,
      user: userId,
    });
    if (!execution) {
      throw new NoteError('Execution not found', 404);
    }
    const artifact = await NoteExecutionArtifact.findOne({
      _id: artifactId,
      executionId: execution._id,
    });
    if (!artifact) {
      throw new NoteError('Artifact not found', 404);
    }

    if (artifact.artifactType === 'console' && execution.stdout != null) {
      return {
        buffer: Buffer.from(execution.stdout, 'utf8'),
        contentType: 'text/plain; charset=utf-8',
        artifact: serializeArtifact(artifact),
      };
    }

    if (artifact.artifactType === 'widget' && streamArtifactFromEngine) {
      const { stream, contentType, contentLength } = await streamArtifactFromEngine(
        conversationId,
        artifact.relativePath,
      );
      // The engine reports each page's size; a page of another size is no longer the run's.
      const length = contentLength != null ? Number(contentLength) : null;
      if (length != null && artifact.byteSize > 0 && length !== artifact.byteSize) {
        stream.destroy();
        throw new NoteError('A later cell replaced this output; run this cell again', 410);
      }
      if (length != null && length > MAX_WIDGET_BYTES) {
        stream.destroy();
        throw new NoteError('Interactive output too large', 413);
      }
      return {
        stream: capped(stream, MAX_WIDGET_BYTES),
        contentLength,
        contentType: artifact.mimeType || contentType,
        artifact: serializeArtifact(artifact),
      };
    }

    if (artifact.artifactType === 'file' && streamArtifactFromEngine) {
      const { stream, contentType, contentLength, lastModified } = await streamArtifactFromEngine(
        conversationId,
        artifact.relativePath,
      );
      if (replacedSinceRun(artifact, contentLength, lastModified)) {
        stream.destroy();
        throw new NoteError('A later cell replaced this file; download it from that cell', 410);
      }
      return {
        stream,
        contentLength,
        contentType: artifact.mimeType || contentType,
        artifact: serializeArtifact(artifact),
      };
    }

    const { buffer, contentType } = await fetchArtifactFromEngine(
      conversationId,
      artifact.relativePath,
    );
    return {
      buffer,
      contentType: artifact.mimeType || contentType,
      artifact: serializeArtifact(artifact),
    };
  }

  return { executeCell, getExecution, listExecutions, cancelExecution, getArtifactContent };
}
