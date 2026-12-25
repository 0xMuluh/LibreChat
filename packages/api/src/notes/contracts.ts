import type { Types } from 'mongoose';

export type Status = 'queued' | 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled';
/**
 * Where a run is. `preparing_files` and `engine_not_answering` are set by LibreChat, the
 * rest by the engine.
 */
export type Phase =
  | 'preparing_files'
  | 'engine_not_answering'
  | 'waiting_for_slot'
  | 'starting_pod'
  | 'waiting_for_cell'
  | 'starting_r'
  | 'restoring_session'
  | 'running'
  | 'done'
  | 'interrupted';
export interface Cell {
  messageId: string | null;
  blockKey: string | null;
  position: number;
  status: string;
  createdAt?: Date;
  updatedAt?: Date;
  conversationId: string;
  user: string;
  latestRevisionId: Types.ObjectId | null;
  latestExecutionId: Types.ObjectId | null;
}
export interface Revision {
  language: string;
  createdAt?: Date;
  cellId: Types.ObjectId;
  conversationId: string;
  user: string;
  revision: number;
  content: string;
  /** The agent's account of the analysis choices in this code, with links to the books. */
  choices?: string | null;
}
export interface Execution {
  /** The analysis choices of the revision it ran, so the page needs no second request. */
  choices?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  cellId: Types.ObjectId;
  revisionId: Types.ObjectId;
  conversationId: string;
  user: string;
  status: Status;
  attempt: number;
  timeoutSeconds: number;
  startedAt: Date;
  finishedAt?: Date;
  cancelRequested?: boolean;
  stdout?: string;
  markdown?: string;
  error?: string | null;
  engineCellId?: string | null;
  engineRunDir?: string | null;
  phase?: Phase | null;
  phaseStartedAt?: Date | null;
  /** When R began running the cell; the time limit counts from here. */
  rStartedAt?: Date | null;
  /** The engine's `book_refs`, stored as received. */
  bookRefs?: Record<string, unknown> | null;
  /** The run wrote more files than the engine lists; only the first ones are artifacts. */
  filesTruncated?: boolean;
}
export interface EventPayload {
  error?: string | null;
  phase?: Phase;
  phaseStartedAt?: Date;
}
export interface Event {
  payload?: EventPayload | null;
  createdAt?: Date;
  executionId: Types.ObjectId;
  conversationId: string;
  sequence: number;
  eventType: string;
  status: Status;
}
export interface Artifact {
  createdAt?: Date;
  executionId: Types.ObjectId;
  conversationId: string;
  user: string;
  artifactType: 'console' | 'plot' | 'table' | 'file' | 'widget';
  relativePath: string;
  mimeType: string;
  byteSize: number;
  /** A file a cell saved: its modification time on the engine when the run ended. */
  modifiedAt?: Date | null;
  previewMarkdown?: string | null;
  rows?: number | null;
  cols?: number | null;
}
export interface NoteEngineResult {
  success?: boolean;
  cancelled?: boolean;
  timed_out?: boolean;
  /** The session of a stopped cell lives on; false or absent when it was killed. */
  session_kept?: boolean;
  /** Present when the code ran to its end or to its first error. */
  done?: unknown;
  stdout?: string;
  markdown?: string;
  error?: string;
  cell_id?: string;
  engine_run_dir?: string;
  run_dir?: string;
  plots?: string[];
  /** Interactive outputs the run saved, one self-contained HTML page each. */
  widgets?: { url?: string; file?: string; bytes?: number }[];
  tables?: { url?: string; file?: string; markdown?: string; rows?: number; cols?: number }[];
  /** Files the run wrote, relative to the note folder (at most 50). */
  files?: { path?: string; bytes?: number; mtime_ns?: number; url?: string }[];
  files_truncated?: boolean;
  book_refs?: Record<string, unknown> | null;
  /** Set by LibreChat: the engine no longer knows the run (server restart). */
  interrupted?: boolean;
  /** Set by LibreChat when its safety stop ended the run. */
  stopped_after_seconds?: number;
}
/** Answer of `GET /api/executions/{execution_id}` on the engine. */
export interface NoteEngineStatus {
  phase: Phase;
  phase_started_at?: string | number | null;
  started_at?: string | number | null;
  cancel_requested?: boolean;
  output?: string;
  next_offset?: number;
  done?: boolean;
  result?: NoteEngineResult | null;
}
export interface NoteEngineStartInput {
  code: string;
  /** The cell's language; the engine runs it with the executor registered for it. */
  language: string;
  threadId: string;
  executionId: string;
  timeoutSeconds: number;
  /** Whose cell it is, for the engine's events. */
  userId: string;
}
