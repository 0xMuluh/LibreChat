import { isUUID } from 'librechat-data-provider';
import type { Readable } from 'stream';
import type { NoteDependencies } from './serviceTypes';
import { createAgentCellRunner, createNoteAgentLifecycle, isInsideNote } from './agent';
import { isFileSnapshotKillSwitchActive } from '~/shared-links/config';
import { cellRefsFilter, collectCellRefs } from './shareScope';
import { createExecutionStore } from './executions';
import { serializeArtifact } from './serialization';
import { createAgentReviewer } from './reviewTools';
import { createAgentCellReader } from './readCell';
import { createExecutionWorker } from './worker';
import { createEngineRunner } from './runner';
import { createReviewStore } from './review';
import { createEventStore } from './events';
import { createCellStore } from './cells';
import { reviewLimits } from './mcp';
import { NoteError } from './errors';

/**
 * Whether a new note may have this id: a UUID as the app makes them. The id is also the name of
 * the note's folder, and some disks take capital and small letters as the same.
 */
export function isNewNoteId(id: string): boolean {
  return isUUID.safeParse(id).success && id === id.toLowerCase();
}

export type NoteService = ReturnType<typeof createCellStore> &
  ReturnType<typeof createExecutionStore> &
  ReturnType<typeof createEventStore> &
  ReturnType<typeof createExecutionWorker> &
  ReturnType<typeof createReviewStore> & {
    agentLifecycle: ReturnType<typeof createNoteAgentLifecycle>;
    runAgentCell: ReturnType<typeof createAgentCellRunner>;
    readAgentCell: ReturnType<typeof createAgentCellReader>;
    /** Answers the agent's code review tools. */
    answerReviewTool: ReturnType<typeof createAgentReviewer>;
    assertConversationAccess(
      conversationId: string,
      userId?: string,
      options?: { readOnly?: boolean },
    ): Promise<{ conversationId: string; userId: string; isShared?: boolean }>;
    resolveUserForConversation(conversationId: string): Promise<string | null>;
    /** Refuses another user's note, and a new one under an id the app does not make. */
    assertOwnOrNewNote(conversationId: string, userId: string): Promise<void>;
    getShareScope(shareId: string): Promise<NoteShareScope | null>;
    readArtifact(file: { conversationId: string; path: string }): Promise<NoteArtifactFile>;
    serializeArtifact: typeof serializeArtifact;
  };

/** A file in a note's folder; `bytes` is null when the engine sends it compressed. */
export interface NoteArtifactFile {
  stream: Readable;
  contentType: string;
  bytes: number | null;
}

/**
 * What a share opens: the cells and code reviews its messages reference, and the cells' files if
 * it includes them.
 */
export interface NoteShareScope {
  cellIds: Set<string>;
  reviewIds: Set<string>;
  includeFiles: boolean;
}

export function createNoteService(deps: NoteDependencies): NoteService {
  const cells = createCellStore(deps.models, deps.getMessageConversation, deps.onEvent);
  const events = createEventStore(deps.models);
  const runner = createEngineRunner(deps, events.appendEvent);
  const agentLifecycle = createNoteAgentLifecycle(deps.models, deps.onEvent);
  const worker = createExecutionWorker(deps, events.appendEvent, runner, agentLifecycle.finish);
  const executions = createExecutionStore(
    deps,
    events.appendEvent,
    worker.enqueueExecution,
    worker.resumeExecution,
  );
  async function assertConversationAccess(
    conversationId: string,
    userId?: string,
    options?: { readOnly?: boolean },
  ): Promise<{ conversationId: string; userId: string; isShared?: boolean }> {
    const Conversation = deps.getConversationModel?.();
    if (Conversation && userId) {
      const convo = await Conversation.findOne({ conversationId, user: userId })
        .select('_id user')
        .lean();
      if (convo) {
        return { conversationId, userId: String(convo.user || userId) };
      }
    }

    if (options?.readOnly) {
      const SharedLink = deps.getSharedLinkModel?.();
      if (SharedLink) {
        const now = new Date();
        // Only the share's own id opens it; the note's conversation id stays private. A chat
        // shared with a project is no link and has its own access check.
        const shared = await SharedLink.findOne({
          shareId: conversationId,
          projectId: null,
          $and: [
            {
              $or: [
                { expiredAt: { $exists: false } },
                { expiredAt: null },
                { expiredAt: { $gt: now } },
              ],
            },
          ],
        })
          .select('conversationId user')
          .lean();
        if (shared?.conversationId) {
          return {
            conversationId: String(shared.conversationId),
            userId: String(shared.user),
            isShared: true,
          };
        }
      }
    }

    if (!Conversation && !deps.getSharedLinkModel?.()) {
      return { conversationId, userId: userId || 'system' };
    }

    throw new NoteError('Conversation not found', 404);
  }

  /** Whose note it is; one whose first reply is still being written is known by what is in it. */
  async function resolveUserForConversation(conversationId: string) {
    const Conversation = deps.getConversationModel();
    const conversation = await Conversation?.findOne({ conversationId }).select('user').lean();
    if (conversation) {
      return conversation.user ? String(conversation.user) : null;
    }
    const [cell, review] = await Promise.all([
      deps.models.NoteCell.findOne({ conversationId }).select('user').lean(),
      deps.models.NoteReview.findOne({ conversationId }).select('user').lean(),
    ]);
    const user = cell?.user ?? review?.user;
    return user ? String(user) : null;
  }

  async function assertOwnOrNewNote(conversationId: string, userId: string) {
    const owner = await resolveUserForConversation(conversationId);
    if (owner && owner !== userId) {
      throw new NoteError('Conversation not found', 404);
    }
    if (!owner && !isNewNoteId(conversationId)) {
      throw new NoteError('Invalid conversation id', 400);
    }
  }

  async function getArtifactContent(
    conversationId: string,
    userId: string,
    cellId: string,
    executionId: string,
    artifactId: string,
  ) {
    const content = await executions.getArtifactContent(
      conversationId,
      userId,
      cellId,
      executionId,
      artifactId,
    );
    deps.onEvent?.('note.artifact.read', {
      conversationId,
      userId,
      cellId,
      path: content.artifact.relativePath,
      download: content.artifact.artifactType === 'file',
    });
    return content;
  }

  /**
   * A file in the note's folder, for an add-on, which decides who may read it. The path only has
   * to stay inside the note, and the note's id has to name one folder, since the engine resolves
   * `.`, `..` and a decoded `/` in its URL; the engine answers 404 for a file that is not there.
   */
  async function readArtifact({ conversationId, path }: { conversationId: string; path: string }) {
    if (['', '.', '..'].includes(conversationId) || conversationId.includes('/')) {
      throw new NoteError('Not a note', 400);
    }
    if (!isInsideNote(path)) {
      throw new NoteError('The path is outside the note', 400);
    }
    const { stream, contentType, contentLength } = await deps.streamArtifactFromEngine!(
      conversationId,
      path,
    );
    return { stream, contentType, bytes: contentLength == null ? null : Number(contentLength) };
  }

  /** One read of the share's messages and one of its cells and reviews, per request. */
  async function getShareScope(shareId: string): Promise<NoteShareScope | null> {
    const source = await deps.getSharedLinkSource?.(shareId);
    if (!source) {
      return null;
    }
    const note = { conversationId: source.conversationId, user: source.user };
    const refs = source.user ? collectCellRefs(source.messages) : null;
    const filter = refs && cellRefsFilter(refs);
    const [cells, reviews] = await Promise.all([
      filter
        ? deps.models.NoteCell.find({ ...note, ...filter })
            .select('_id')
            .lean()
        : [],
      refs?.reviewIds?.length
        ? deps.models.NoteReview.find({ ...note, _id: { $in: refs.reviewIds } })
            .select('_id')
            .lean()
        : [],
    ]);
    return {
      cellIds: new Set(cells.map((cell) => String(cell._id))),
      reviewIds: new Set(reviews.map((review) => String(review._id))),
      includeFiles: source.snapshotFiles !== false && !isFileSnapshotKillSwitchActive(),
    };
  }

  return {
    createCell: cells.createCell,
    findOrCreateCell: cells.findOrCreateCell,
    listCells: cells.listCells,
    getCell: cells.getCell,
    getCellByBlockKey: cells.getCellByBlockKey,
    appendRevision: cells.appendRevision,
    executeCell: executions.executeCell,
    getExecution: executions.getExecution,
    listExecutions: executions.listExecutions,
    cancelExecution: executions.cancelExecution,
    getArtifactContent,
    appendEvent: events.appendEvent,
    listEvents: events.listEvents,
    enqueueExecution: worker.enqueueExecution,
    resumeExecution: worker.resumeExecution,
    trackExecution: worker.trackExecution,
    waitForExecution: worker.waitForExecution,
    sweepExecutions: worker.sweepExecutions,
    agentLifecycle,
    runAgentCell: createAgentCellRunner({
      lifecycle: agentLifecycle,
      resolveUser: resolveUserForConversation,
      bridgeConversationFiles: deps.bridgeConversationFiles,
      engine: runner,
      cancelExecution: executions.cancelExecution,
      track: worker.trackExecution,
      checkWrite: deps.checkWrite,
    }),
    readAgentCell: createAgentCellReader(deps.models),
    ...createReviewStore(deps.models, reviewLimits),
    answerReviewTool: createAgentReviewer({
      models: deps.models,
      limits: reviewLimits,
      resolveUser: resolveUserForConversation,
      checkWrite: deps.checkWrite,
      fetchGitHub: deps.fetchGitHub,
    }),
    assertConversationAccess,
    resolveUserForConversation,
    assertOwnOrNewNote,
    getShareScope,
    readArtifact,
    serializeArtifact,
  };
}
