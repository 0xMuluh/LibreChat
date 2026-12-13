import type { TNotesConfig } from 'librechat-data-provider';
import { NoteError } from './errors';

/** The MCP server that runs notes. */
export const NOTES_MCP_SERVER = 'notethreads';

/** Tools that act on the note the request comes from. */
const NOTE_BOUND_TOOLS = new Set([
  'execute_r_cell',
  'read_cell',
  'search_bioc_books',
  'search_literature',
]);

const DEFAULT_NOTES_CONFIG: TNotesConfig = { languages: ['r'], boundServers: [] };

/** `notes` from librechat.yaml; set once at startup, before the MCP servers are inspected. */
let notesConfig = DEFAULT_NOTES_CONFIG;

export function setNotesConfig(config: TNotesConfig | undefined): void {
  notesConfig = config ?? DEFAULT_NOTES_CONFIG;
}

/** Whether a server is listed in `notes.boundServers`. */
export function isNoteBoundServer(server: string): boolean {
  return notesConfig.boundServers.includes(server);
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

function hasThreadIdInput(inputSchema?: Record<string, unknown>): boolean {
  const properties = inputSchema?.properties;
  return typeof properties === 'object' && properties !== null && 'thread_id' in properties;
}

/**
 * Bind these tools to the authenticated host conversation, never a model-selected thread. A
 * tool of a server in `notes.boundServers` is bound when its input schema has a `thread_id`,
 * and whenever the model sends one, so an unreadable schema never lets the model pick a note.
 */
export function bindNoteThread<T extends object>(
  server: string,
  tool: string,
  args: T | undefined,
  conversationId?: string | null,
  inputSchema?: Record<string, unknown>,
): T | (T & { thread_id: string }) | { thread_id: string } | undefined {
  if (server === NOTES_MCP_SERVER && NOTE_BOUND_TOOLS.has(tool)) {
    return conversationId ? { ...args, thread_id: conversationId } : args;
  }
  const bound =
    isNoteBoundServer(server) &&
    (hasThreadIdInput(inputSchema) || (args != null && 'thread_id' in args));
  if (!bound) {
    return args;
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
