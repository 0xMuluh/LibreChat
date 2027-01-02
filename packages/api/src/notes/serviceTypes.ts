import type { Model, Types } from 'mongoose';
import type { Readable } from 'stream';
import type {
  Cell,
  Revision,
  Execution,
  Event,
  Artifact,
  Phase,
  Status,
  NoteReview,
  NoteReviewComment,
  NoteEngineStatus,
  NoteEngineStartInput,
} from './contracts';
export type GitHubFetch = (input: string, init?: RequestInit) => Promise<Response>;
export type Identifier = string | Types.ObjectId;
/** What the note service reports as a note changes, by event name. */
export interface NoteEventPayloads {
  'note.cell.created': { conversationId: string; userId: string; cellId: string; language: string };
  'note.cell.revised': {
    conversationId: string;
    userId: string;
    cellId: string;
    revisionId: string;
    language: string;
  };
  'note.cell.executed': {
    conversationId: string;
    userId: string;
    cellId: string;
    executionId: string;
    language: string;
  };
  'note.execution.finished': {
    conversationId: string;
    userId: string;
    cellId: string;
    executionId: string;
    status: Status;
    /** The files the run wrote, relative to the note's folder. */
    files: string[];
  };
  'note.artifact.read': {
    conversationId: string;
    userId: string;
    cellId: string;
    path: string;
    /** True for a file the run wrote, which is sent as a download. */
    download: boolean;
  };
  /** A conversation was copied into a new one, with its note. */
  'note.forked': { sourceConversationId: string; conversationId: string; userId: string };
  /**
   * A note was opened to others by a link or, with `projectId`, to the members of a project; there
   * `shareId` is the shared chat's id, and an update of what is shared raises the event again.
   */
  'note.share.created': {
    conversationId: string;
    userId: string;
    shareId: string;
    projectId?: string;
  };
  'note.share.removed': {
    conversationId: string;
    userId: string;
    shareId: string;
    projectId?: string;
  };
  /**
   * The user deleted a note of theirs. `filesLeft` is true when the engine could not remove the
   * note's folder, which then stays there; otherwise it is gone, with every file in it.
   */
  'note.deleted': { conversationId: string; userId: string; filesLeft: boolean };
}
export type NoteEventListener = <E extends keyof NoteEventPayloads>(
  event: E,
  payload: NoteEventPayloads[E],
) => void;
export interface NoteModels {
  NoteCell: Model<Cell>;
  NoteCellRevision: Model<Revision>;
  NoteCellExecution: Model<Execution>;
  NoteExecutionEvent: Model<Event>;
  NoteExecutionArtifact: Model<Artifact>;
  NoteReview: Model<NoteReview>;
  NoteReviewComment: Model<NoteReviewComment>;
}
export interface NoteDependencies {
  models: NoteModels;
  getConversationModel: () => Model<{ conversationId: string; user: string }> | undefined;
  getSharedLinkModel?: () =>
    | Model<{
        conversationId: string;
        user: string;
        shareId: string;
        projectId?: string | null;
        expiredAt?: Date;
      }>
    | undefined;
  /** The messages a share publishes, up to its target; null when the share is gone. */
  getSharedLinkSource?: (shareId: string) => Promise<{
    conversationId: string;
    user?: string;
    snapshotFiles?: boolean;
    messages: Array<{ text?: string | null; content?: unknown }>;
  } | null>;
  /** The conversation a user's saved message belongs to; null when no such message is saved. */
  getMessageConversation?: (messageId: string, userId: string) => Promise<string | null>;
  bridgeConversationFiles: (conversationId: string, userId: string) => Promise<void>;
  /** Starts the cell on the engine and returns at once. */
  startExecution: (input: NoteEngineStartInput) => Promise<{ phase?: Phase }>;
  /** The run's status on the engine; null when the engine does not know it. */
  getExecutionStatus: (input: {
    threadId: string;
    executionId: string;
    offset: number;
  }) => Promise<NoteEngineStatus | null>;
  /** The error a cell ends with when status requests kept failing; names the engine's host. */
  engineUnreachableError?: (cause: unknown) => Error;
  /** Pause between two status requests; replaced in specs. */
  pollSleep?: (ms: number) => Promise<void>;
  fetchArtifactFromEngine: (
    conversationId: string,
    relativePath: string,
  ) => Promise<{ buffer: Buffer; contentType: string }>;
  /** Streams a file the run wrote, which can be too large to hold in memory. */
  streamArtifactFromEngine?: (
    conversationId: string,
    relativePath: string,
  ) => Promise<{
    stream: Readable;
    contentType: string;
    contentLength?: string | null;
    lastModified?: string | null;
  }>;
  signalCancel: (conversationId: string, executionId: string) => Promise<void>;
  /** Reads GitHub for a code review; the deployment's proxy-aware fetch when not given. */
  fetchGitHub?: GitHubFetch;
  /** Told of each change to a note: cells created, revised and run, runs finished, files read. */
  onEvent?: NoteEventListener;
  /** Asks whether the agent may write to the note; a reason refuses the write. */
  checkWrite?: (write: {
    userId: string;
    conversationId: string;
    kind: 'note.revise' | 'note.execute';
  }) => Promise<string | null>;
}
export interface CellInput {
  conversationId: string;
  userId: string;
  content?: string;
  cellId?: string | null;
  messageId?: string | null;
  blockKey?: string | null;
  position?: number;
  /** The cell's language; R when not given. */
  language?: string;
}
export interface RevisionInput {
  conversationId: string;
  userId: string;
  cellId: string;
  content: string;
  /** The revision's language; the cell's current one when not given. */
  language?: string;
}
export interface ExecutionInput {
  conversationId: string;
  userId: string;
  cellId: string;
  revisionId?: string | null;
  timeoutSeconds?: number;
}
