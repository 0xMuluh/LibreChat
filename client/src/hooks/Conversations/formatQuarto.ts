import { ContentTypes } from 'librechat-data-provider';
import type { TMessage, TMessageContentParts } from 'librechat-data-provider';
import type { NoteCell, NoteCellExecutionStatus } from '~/data-provider/Notes/notesCellsApi';
import {
  commitUrl,
  shortCommit,
  repositoryOf,
  parseReviewHeader,
  withoutReviewHeader,
} from '~/components/Notes/Review/text';
import { parseCellMeta } from '~/components/Notes/parsing';

export type TextValue = string | { value?: string | null } | null | undefined;

export interface RCellToolPayload {
  code: string;
  cellId?: string;
  /** The key a cell is saved under for the call that made or last reran it. */
  blockKey?: string;
  title?: string;
  /** The cell's saved language, from the tool's output; R when it names none. */
  language?: string;
  /** How the cell's last run ended. */
  status?: NoteCellExecutionStatus;
}

export interface QuartoExportOptions {
  title?: string;
  includeOptions?: boolean;
  pruneSuperseded?: boolean;
  theme?: string;
  toc?: boolean;
}

export const getTextValue = (value: TextValue): string => {
  if (typeof value === 'string') {
    return value;
  }
  return value?.value ?? '';
};

/** Runs that did not work: a render would stop at such a cell, or run into its time limit again. */
export const NOT_WORKING = new Set<NoteCellExecutionStatus | undefined>([
  'failed',
  'timed_out',
  'cancelled',
]);

/** The saved cell of a call, by its id or, when a stopped reply left no output, by its key. */
export function findCell(call: RCellToolPayload, cells: NoteCell[]): NoteCell | undefined {
  return (
    cells.find((cell) => cell.id === call.cellId) ??
    cells.filter((cell) => call.blockKey != null && cell.blockKey === call.blockKey).pop()
  );
}

/** A cell as the note holds it now; the user may have edited it since the agent wrote it. */
export function cellNow({ id, revision, latestExecution }: NoteCell): RCellToolPayload {
  return {
    cellId: id,
    code: (revision?.content ?? '').trim(),
    language: revision?.language,
    // A run of older code says nothing about the code saved after it.
    status: latestExecution?.revisionId === revision?.id ? latestExecution?.status : undefined,
  };
}

/**
 * Build standard Quarto document YAML frontmatter.
 */
export function buildQuartoFrontmatter(
  title?: string,
  options?: { toc?: boolean; theme?: string; date?: string },
): string {
  const docTitle = (title || 'Analysis').replace(/"/g, '\\"');
  const dateStr = options?.date ?? new Date().toISOString().split('T')[0];
  const toc = options?.toc !== false;
  const theme = options?.theme || 'cosmo';

  return `---
title: "${docTitle}"
date: "${dateStr}"
format:
  html:
    toc: ${toc}
    code-fold: show
    code-tools: true
    theme: ${theme}
execute:
  warning: false
  message: false
---
`;
}

/**
 * Extract the code, cellId, title, language and status from a tool_call content part.
 */
export function parseRCellToolCall(part: TMessageContentParts): RCellToolPayload | null {
  if (part.type !== ContentTypes.TOOL_CALL) {
    return null;
  }

  const toolCall = (part as { tool_call?: Record<string, unknown> }).tool_call;
  if (!toolCall) {
    return null;
  }

  // Determine tool / function name
  const name = String(
    toolCall.name ||
      (toolCall.function as { name?: string } | undefined)?.name ||
      toolCall.function_name ||
      '',
  );

  const isRCell = name === 'execute_r_cell' || name.includes('execute_r_cell');
  if (!isRCell) {
    return null;
  }

  // Parse arguments
  let args: unknown =
    toolCall.args || (toolCall.function as { arguments?: unknown } | undefined)?.arguments;
  if (typeof args === 'string') {
    const raw = args;
    try {
      args = JSON.parse(raw);
    } catch {
      // Streamed or unparsed args
      const codeMatch = /"code"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw);
      if (codeMatch && codeMatch[1]) {
        try {
          args = { code: JSON.parse(`"${codeMatch[1]}"`) };
        } catch {
          args = { code: codeMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') };
        }
      } else if (!raw.trim().startsWith('{')) {
        args = { code: raw.trim() };
      }
    }
  }

  const argsObj =
    typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
  const code = String(argsObj.code || '').trim();
  const title = argsObj.title ? String(argsObj.title).trim() : undefined;

  const output = typeof toolCall.output === 'string' ? toolCall.output : '';
  const meta = parseCellMeta(output);
  // The output's id comes first: in a copied note the arguments still name the first note's cell.
  let cellId = meta.cellId ?? (argsObj.cell_id ? String(argsObj.cell_id).trim() : undefined);
  // The language OmicsBase saved the cell in, after checking it against notes.languages. Only the
  // header OmicsBase writes on the first line counts, so the cell's own output never names it,
  // and only a bare engine name, so it adds no chunk option.
  const language = /^<!--\s*noteCell\s[^>\n]*?\slanguage=([a-z][a-z0-9_]*)\s/.exec(output)?.[1];
  if (!cellId && output) {
    const metaMatch = /<!--\s*noteCell\s+cellId=([^\s]+)/.exec(output);
    if (metaMatch && metaMatch[1]) {
      cellId = metaMatch[1].trim();
    } else {
      const tagMatch = /\[cell_id:\s*"([^"]+)"\]/.exec(output);
      if (tagMatch && tagMatch[1]) {
        cellId = tagMatch[1].trim();
      }
    }
  }

  // A refused call saved no cell and ran nothing.
  if (!code || output.startsWith('Could not save the code cell')) {
    return null;
  }

  const blockKey = toolCall.id ? `tool-${toolCall.id}` : undefined;
  return { code, cellId, blockKey, title, language, status: meta.status };
}

/** The line an exported note has for a code review: its repository, at the commit reviewed. */
export function formatReviewStart(part: TMessageContentParts): string | null {
  const toolCall = (part as { tool_call?: { name?: string; args?: unknown; output?: unknown } })
    .tool_call;
  const output = typeof toolCall?.output === 'string' ? toolCall.output : '';
  if (!toolCall?.name?.includes('start_code_review') || !parseReviewHeader(output)) {
    return null;
  }
  const repository =
    /^Repository: ([\w.-]+\/[\w.-]+)/m.exec(output)?.[1] ?? repositoryOf(toolCall.args);
  const commit = /^Commit: ([0-9a-f]{40})\b/m.exec(output)?.[1];
  if (!repository) {
    return null;
  }
  return commit
    ? `Code review of [${repository}](${commitUrl({ repository, commit })}) at commit ${shortCommit(commit)}.`
    : `Code review of ${repository}.`;
}

/**
 * Format a cell into a Quarto chunk run by its language's engine (```{r} ... ```).
 */
export function formatQuartoChunk(cell: RCellToolPayload, index: number): string {
  const label = cell.cellId ? cell.cellId.replace(/[^a-zA-Z0-9-]/g, '-') : `cell-${index + 1}`;
  const lines = [`\`\`\`{${cell.language || 'r'}}`, `#| label: ${label}`];

  if (cell.title) {
    lines.push(`#| fig-cap: "${cell.title.replace(/"/g, '\\"')}"`);
  }

  lines.push('#| echo: true', '', cell.code, '```');
  return lines.join('\n');
}

/**
 * Synthesize conversation messages and NoteCells into a single .qmd document. A cell is exported
 * where the messages last ran it, with the code it holds now, unless that code did not work.
 */
export function synthesizeThreadToQuarto({
  messages,
  cells = [],
  title,
  includeOptions = true,
  pruneSuperseded = true,
  theme,
  toc,
}: {
  messages: (Partial<TMessage> | undefined | null)[];
  /** The note's saved cells; a call whose cell is not among them is exported as it was made. */
  cells?: NoteCell[];
  title?: string;
  includeOptions?: boolean;
  pruneSuperseded?: boolean;
  theme?: string;
  toc?: boolean;
}): string {
  const readCell = (part: TMessageContentParts): RCellToolPayload | null => {
    const call = parseRCellToolCall(part);
    const saved = call && findCell(call, cells);
    return saved ? { ...call, ...cellNow(saved) } : call;
  };
  const validMessages = messages.filter(
    (m): m is Partial<TMessage> => m != null && typeof m === 'object',
  );

  // 1. Identify superseded cells if pruneSuperseded is true
  const latestCellOccurrences = new Map<string, { msgIndex: number; partIndex: number }>();
  if (pruneSuperseded) {
    validMessages.forEach((msg, mIdx) => {
      if (!Array.isArray(msg.content)) return;
      msg.content.forEach((part, pIdx) => {
        if (!part) return;
        const cell = readCell(part as TMessageContentParts);
        if (cell && cell.cellId) {
          latestCellOccurrences.set(cell.cellId, { msgIndex: mIdx, partIndex: pIdx });
        }
      });
    });
  }

  const sections: string[] = [];

  // Frontmatter
  if (includeOptions) {
    sections.push(buildQuartoFrontmatter(title, { theme, toc }).trimEnd());
  }

  let chunkCounter = 0;

  // Process messages sequentially
  validMessages.forEach((msg, mIdx) => {
    const isUser = msg.isCreatedByUser || msg.sender === 'User';

    if (isUser) {
      const userText = (msg.text || '').trim();
      if (userText) {
        // Clean multi-line user queries into neat markdown sections
        const lines = userText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        const header = lines[0].replace(/^[#\s*->]+/, '');
        if (lines.length === 1) {
          sections.push(`## ${header}`);
        } else {
          sections.push(`## ${header}\n\n${lines.slice(1).join('\n\n')}`);
        }
      }
      return;
    }

    // Assistant message processing
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      msg.content.forEach((part, pIdx) => {
        if (!part) return;

        // 1. Narrative text
        if (part.type === ContentTypes.TEXT || (part.type as string) === ContentTypes.TEXT_DELTA) {
          const textPart = part as { text?: TextValue; text_delta?: TextValue };
          const text = getTextValue(textPart.text_delta ?? textPart.text).trim();
          if (text) {
            // Strip out raw internal noteCell HTML comments if present
            const cleanText = withoutReviewHeader(text)
              .replace(/<!--\s*noteCell[\s\S]*?-->/g, '')
              .replace(/\[cell_id:\s*"[^"]*"\]/g, '')
              .trim();
            if (cleanText) {
              sections.push(cleanText);
            }
          }
          return;
        }

        // 2. NoteCell R execution
        if (part.type === ContentTypes.TOOL_CALL) {
          const cell = readCell(part as TMessageContentParts);
          if (cell && !NOT_WORKING.has(cell.status)) {
            // Check if superseded
            if (pruneSuperseded && cell.cellId) {
              const latest = latestCellOccurrences.get(cell.cellId);
              if (latest && (latest.msgIndex !== mIdx || latest.partIndex !== pIdx)) {
                // Superseded by a later revision of this cellId
                return;
              }
            }

            sections.push(formatQuartoChunk(cell, chunkCounter++));
          }
          const review = formatReviewStart(part as TMessageContentParts);
          if (review) {
            sections.push(review);
          }
          // Other tool calls (e.g. search_bioc_books) are skipped for clean document output
          return;
        }

        // Ignore THINK, ACTIVITY_LABEL, etc.
      });
    } else if (msg.text) {
      const text = withoutReviewHeader(msg.text)
        .replace(/<!--\s*noteCell[\s\S]*?-->/g, '')
        .replace(/\[cell_id:\s*"[^"]*"\]/g, '')
        .trim();
      if (text) {
        sections.push(text);
      }
    }
  });

  return sections.join('\n\n') + '\n';
}
