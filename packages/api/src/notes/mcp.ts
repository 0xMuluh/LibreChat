import { notesConfigSchema } from 'librechat-data-provider';
import type { TNotesConfig } from 'librechat-data-provider';
import { NoteError } from './errors';

/** The MCP server that runs notes. */
export const NOTES_MCP_SERVER = 'notethreads';

/** The `_meta` key of a tool call under which the notes server is told who calls. */
export const NOTE_CALLER_META = 'fi.utu.omicsbase/caller';

/** The code review tools, which OmicsBase answers from what it keeps with the note. */
const REVIEW_TOOLS = ['start_code_review', 'read_review_file', 'add_review_comments'];

/** Tools that act on the note the request comes from. */
const NOTE_BOUND_TOOLS = new Set([
  'execute_r_cell',
  'read_cell',
  'search_bioc_books',
  'search_literature',
  ...REVIEW_TOOLS,
]);

/** Limits of a code review, `notes.reviews`. */
export type ReviewLimits = TNotesConfig['reviews'];
type NotesSettings = Omit<TNotesConfig, 'reviews'> & { reviews?: ReviewLimits };

const DEFAULT_NOTES_CONFIG: NotesSettings = { languages: ['r'], boundServers: [] };

/** `notes` from librechat.yaml; set once at startup, before the MCP servers are inspected. */
let notesConfig = DEFAULT_NOTES_CONFIG;

export function setNotesConfig(config: NotesSettings | undefined): void {
  notesConfig = config ?? DEFAULT_NOTES_CONFIG;
}

export function reviewLimits(): ReviewLimits {
  return notesConfig.reviews ?? notesConfigSchema.parse({}).reviews;
}

/**
 * Whether a server's tools that take a `thread_id` are bound to the request's note: the notes
 * server always, whatever the configuration says, so an add-on tool on it can never be pointed
 * at another note; and every server listed in `notes.boundServers`.
 */
export function isNoteBoundServer(server: string): boolean {
  return server === NOTES_MCP_SERVER || notesConfig.boundServers.includes(server);
}

/** The notes server's own note tools, which are bound by name before any other step. */
export function isNamedNoteTool(server: string, tool: string): boolean {
  return server === NOTES_MCP_SERVER && NOTE_BOUND_TOOLS.has(tool);
}

/** Whether `notes.languages` names only R, as before the setting existed. */
export function notesRunOnlyR(): boolean {
  return notesConfig.languages.every((language) => language === 'r');
}

/**
 * The language a cell names, one of `notes.languages`. While notes run only R the value is
 * ignored, as before the setting existed; a blank value names no language.
 */
export function cellLanguage(language: unknown): string | undefined {
  const { languages } = notesConfig;
  const name = language == null ? '' : String(language).trim();
  if (!name || notesRunOnlyR()) {
    return undefined;
  }
  if (!languages.includes(name)) {
    throw new NoteError(`Unknown cell language: ${name}. Notes run ${languages.join(', ')}.`, 400);
  }
  return name;
}

function hasThreadIdInput(inputSchema: Record<string, unknown>): boolean {
  const properties = inputSchema.properties;
  return typeof properties === 'object' && properties !== null && 'thread_id' in properties;
}

/**
 * Whether a call to a tool of a note-bound server (`isNoteBoundServer`) needs the request's
 * note: its input schema has a `thread_id`, or the schema cannot be read, since the binding
 * fails closed.
 */
export function isNoteBoundServerTool(
  server: string,
  inputSchema?: Record<string, unknown>,
): boolean {
  return isNoteBoundServer(server) && (inputSchema == null || hasThreadIdInput(inputSchema));
}

/**
 * Bind these tools to the authenticated host conversation, never a model-selected thread, and
 * likewise the tools of `notes.boundServers` whose input schema has a `thread_id`. For those the
 * binding fails closed: a call whose schema cannot be read, or that has no note, is refused.
 * Without a conversation the engine is sent an empty thread, which it takes for no note.
 */
export function bindNoteThread<T extends object>(
  server: string,
  tool: string,
  args: T | undefined,
  conversationId?: string | null,
  inputSchema?: Record<string, unknown>,
): T | (T & { thread_id: string }) | { thread_id: string } | undefined {
  if (server === NOTES_MCP_SERVER && NOTE_BOUND_TOOLS.has(tool)) {
    return { ...args, thread_id: conversationId || '' };
  }
  if (!isNoteBoundServerTool(server, inputSchema)) {
    return args;
  }
  if (!inputSchema) {
    throw new NoteError(`${tool} is refused: its input schema could not be read.`, 503);
  }
  if (!conversationId) {
    throw new NoteError(`${tool} acts on a note, and this request belongs to none.`, 400);
  }
  return { ...args, thread_id: conversationId };
}

/** The agent's R cells run through OmicsBase rather than the engine's own tool. */
export function isAgentCellTool(server: string, tool: string): boolean {
  return server === 'notethreads' && tool === 'execute_r_cell';
}

/** The cell check reads a cell of the note through OmicsBase rather than the engine. */
export function isAgentCellReadTool(server: string, tool: string): boolean {
  return server === NOTES_MCP_SERVER && tool === 'read_cell';
}

/** A code review tool, answered by OmicsBase rather than the engine. */
export function isAgentReviewTool(server: string, tool: string): boolean {
  return server === NOTES_MCP_SERVER && REVIEW_TOOLS.includes(tool);
}

/**
 * The input of a server's tool as the model sees it. The agent's cell tool offers a choice of
 * `notes.languages` when it names more than R; OmicsBase answers that tool itself.
 */
export function withCellLanguage<T extends Record<string, unknown>>(
  server: string,
  tool: string,
  inputSchema: T,
): T {
  if (!isAgentCellTool(server, tool) || notesRunOnlyR()) {
    return inputSchema;
  }
  return {
    ...inputSchema,
    properties: {
      ...(inputSchema.properties as Record<string, unknown> | undefined),
      language: {
        type: 'string',
        enum: notesConfig.languages,
        description: 'The language the code is written in; r when left out.',
      },
    },
  };
}
