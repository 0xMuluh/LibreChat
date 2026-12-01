import Anthropic from '@anthropic-ai/sdk';
import { logger } from '@librechat/data-schemas';
import type { Explanation, ExplainBook, ExplainRow } from './contracts';
import type { NoteModels } from './serviceTypes';
import { getSafeErrorMetadata } from '~/utils/errors';
import { NoteError } from './errors';

/**
 * Explain: the analysis decisions in a cell, each tied to the code lines that make it.
 *
 * A separate model call reads only the cell's code and output, not the agent's messages, so it
 * reports what the code decides rather than defending it. Every row it returns is checked against
 * the code: rows whose lines do not call the functions they name are dropped. The Books column
 * comes from the cell's book references and the multiple-testing row from a fixed rule, never
 * from the model.
 */

/** The strongest model in the default group, fixed by OmicsBase whatever model wrote the note. */
export const EXPLAIN_MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS = 16000;
const MAX_OUTPUT_CHARS = 8000;
const MAX_ROWS = 10;
const MAX_TEXT_CHARS = 400;
const MAX_BOOKS_PER_ROW = 2;

export type ExplainErrorCode = 'not_explainable' | 'no_balance' | 'unavailable';

export class ExplainError extends NoteError {
  constructor(
    message: string,
    status: number,
    public code: ExplainErrorCode,
  ) {
    super(message, status);
  }
}

export interface ExplainPrompt {
  system: string;
  user: string;
  schema: Record<string, unknown>;
}

export interface ExplainCompletionResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export type ExplainCompletion = (prompt: ExplainPrompt) => Promise<ExplainCompletionResult>;

/** LibreChat's transaction settings, passed through to `spendTokens`. */
export interface ExplainBilling {
  balance: { enabled?: boolean } | null;
  transactions: { enabled?: boolean } | null;
}

export interface ExplainDependencies {
  models: Pick<NoteModels, 'NoteCellExecution' | 'NoteCellRevision'>;
  complete: ExplainCompletion;
  billing: ExplainBilling;
  findBalance: (userId: string) => Promise<{ tokenCredits?: number } | null>;
  spendTokens: (
    txData: ExplainBilling & {
      user: string;
      conversationId: string;
      model: string;
      context: string;
    },
    usage: { promptTokens: number; completionTokens: number },
  ) => Promise<unknown>;
  now?: () => Date;
}

export interface ExplainInput {
  conversationId: string;
  userId: string;
  cellId: string;
  executionId: string;
}

const R_KEYWORDS = new Set(['if', 'for', 'while', 'function', 'return', 'switch', 'repeat']);
const CALL = /(?:[A-Za-z][A-Za-z0-9.]*:::?)?([A-Za-z.][A-Za-z0-9._]*)\s*\(/g;

/** Hypothesis tests: each call gives a p-value. */
const TESTS = new Set([
  'wilcox.test',
  't.test',
  'kruskal.test',
  'friedman.test',
  'cor.test',
  'fisher.test',
  'chisq.test',
  'prop.test',
  'binom.test',
  'poisson.test',
  'ks.test',
  'oneway.test',
]);
/** Model fits: p-values per coefficient; counted only when fitted repeatedly. */
const MODELS = new Set(['lm', 'glm', 'glm.nb', 'lmer', 'glmer', 'aov', 'anova']);
/** Methods that adjust their p-values themselves. */
const ADJUSTING = new Set([
  'p.adjust',
  'qvalue',
  'fdrtool',
  'pairwise.wilcox.test',
  'pairwise.t.test',
  'pairwise.prop.test',
  'TukeyHSD',
  'ancombc',
  'ancombc2',
  'Maaslin2',
  'maaslin3',
  'results',
  'lfcShrink',
  'topTags',
  'topTable',
  'decideTests',
  'aldex',
  'linda',
  'findMarkers',
  'pairwiseWilcox',
  'pairwiseTTests',
  'differentialTest',
]);
/** Constructs that repeat what is inside them: loops, the apply and map families, grouped verbs. */
const REPEATED =
  /\b(?:for|while|foreach|(?:bp|future_)?[slvmt]?apply|Map|map(?:_[a-z]+)?|by|do|summari[sz]e|reframe|group_modify)\s*\(/g;
const LOOP = /^(?:for|while|foreach)\b/;
const ADJUSTED_NAME =
  /\b(?:p\.adjust|padj|p_adj|p\.adj|adj\.P\.Val|adj_p|p_adjusted|q_value|qvalue|qval|FDR|fdr|BH|BY|holm|bonferroni|hochberg)\b/;

/** A line without its comment; `#` inside a string does not start one. */
function codePart(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/** The functions called on lines `first` to `last` (1-based, inclusive), without packages. */
export function callsOn(lines: string[], first: number, last: number): Set<string> {
  const calls = new Set<string>();
  for (const line of lines.slice(first - 1, last)) {
    for (const match of codePart(line).matchAll(CALL)) {
      if (!R_KEYWORDS.has(match[1])) {
        calls.add(match[1]);
      }
    }
  }
  return calls;
}

function clip(text: unknown): string {
  const value = typeof text === 'string' ? text.trim() : '';
  return value.length > MAX_TEXT_CHARS ? `${value.slice(0, MAX_TEXT_CHARS - 1)}…` : value;
}

function functionName(name: unknown): string {
  return typeof name === 'string'
    ? name
        .trim()
        .replace(/^[A-Za-z][A-Za-z0-9.]*:::?/, '')
        .replace(/\(\)$/, '')
    : '';
}

/**
 * The model's rows that hold up against the code: lines that exist and call at least one of the
 * functions the row names. Only the functions found there are kept.
 */
export function checkRows(
  raw: unknown[],
  lines: string[],
): { rows: Omit<ExplainRow, 'books'>[]; dropped: number } {
  const rows: Omit<ExplainRow, 'books'>[] = [];
  let dropped = 0;
  for (const item of raw) {
    const row = (item ?? {}) as Record<string, unknown>;
    const first = Number(row.first_line);
    const last = Number(row.last_line);
    const decision = clip(row.decision);
    const valid =
      decision !== '' &&
      Number.isInteger(first) &&
      Number.isInteger(last) &&
      first >= 1 &&
      first <= last &&
      last <= lines.length;
    const called = valid ? callsOn(lines, first, last) : new Set<string>();
    const named = Array.isArray(row.functions) ? row.functions.map(functionName) : [];
    const functions = Array.from(new Set(named.filter((name) => called.has(name))));
    if (!valid || functions.length === 0) {
      dropped += 1;
      continue;
    }
    rows.push({
      decision,
      firstLine: first,
      lastLine: last,
      functions,
      check: clip(row.check),
      source: 'model',
    });
  }
  return { rows: rows.slice(0, MAX_ROWS), dropped: dropped + Math.max(0, rows.length - MAX_ROWS) };
}

/** The index of the bracket that closes the one at `open`, skipping strings; the end if none. */
function closing(code: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  let quote: string | null = null;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (pairs[ch]) {
      stack.push(pairs[ch]);
    } else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) {
        return i;
      }
    }
  }
  return code.length;
}

/** The stretches of code that run repeatedly: a loop's body, or the arguments of an apply call. */
function repeatedSpans(code: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const match of code.matchAll(REPEATED)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = closing(code, open);
    if (!LOOP.test(match[0])) {
      spans.push([open, close]);
      continue;
    }
    // A loop's body follows its header: a braced block, or the rest of the line.
    const rest = code.slice(close + 1);
    const lead = rest.match(/^\s*(?:%[A-Za-z]+%\s*)?/)?.[0].length ?? 0;
    const body = close + 1 + lead;
    if (code[body] === '{') {
      spans.push([body, closing(code, body)]);
    } else {
      const lineEnd = code.indexOf('\n', body);
      spans.push([body, lineEnd === -1 ? code.length : lineEnd]);
    }
  }
  return spans;
}

/**
 * A row for several p-values with no correction: test calls on two or more lines, or a test or
 * model fit inside a loop or apply call, with no adjusting call or adjusted-p name in the code
 * or its output.
 */
export function multipleTestingFlag(
  lines: string[],
  output: string,
): Omit<ExplainRow, 'books'> | null {
  const code = lines.map(codePart).join('\n');
  const lineOf = (index: number) => code.slice(0, index).split('\n').length;
  const calls = Array.from(code.matchAll(CALL), (match) => ({
    name: match[1],
    index: match.index ?? 0,
  }));
  const spans = repeatedSpans(code);
  const inside = (index: number) => spans.some(([from, to]) => index > from && index < to);
  const tests = calls.filter((call) => TESTS.has(call.name));
  const repeated = calls.filter(
    (call) => (TESTS.has(call.name) || MODELS.has(call.name)) && inside(call.index),
  );
  const testLines = new Set(tests.map((call) => lineOf(call.index)));
  const adjusted =
    calls.some((call) => ADJUSTING.has(call.name)) ||
    ADJUSTED_NAME.test(code) ||
    ADJUSTED_NAME.test(output);
  if ((testLines.size < 2 && repeated.length === 0) || adjusted) {
    return null;
  }
  const flagged = [...tests, ...repeated];
  const at = flagged.map((call) => lineOf(call.index));
  return {
    decision: 'No multiple-testing correction found',
    firstLine: Math.min(...at),
    lastLine: Math.max(...at),
    functions: Array.from(new Set(flagged.map((call) => call.name))),
    check:
      'The cell gives several p-values and none is adjusted: check whether they need correcting, e.g. with p.adjust(method = "BH").',
    source: 'flag',
  };
}

/** Book sections per function, from the cell's book references. */
export function bookSections(bookRefs: unknown): Map<string, ExplainBook[]> {
  const sections = new Map<string, ExplainBook[]>();
  const refs = (bookRefs as { refs?: unknown } | null)?.refs;
  if (!Array.isArray(refs)) {
    return sections;
  }
  for (const ref of refs as Record<string, unknown>[]) {
    const fn = typeof ref.function === 'string' ? ref.function : '';
    const url = typeof ref.url === 'string' ? ref.url : '';
    if (!fn || !url) {
      continue;
    }
    const label = [ref.book_short, ref.chapter]
      .filter((part) => typeof part === 'string' && part)
      .join(' › ');
    const list = sections.get(fn) ?? [];
    if (!list.some((book) => book.url === url)) {
      list.push({ label, url });
    }
    sections.set(fn, list);
  }
  return sections;
}

function booksFor(functions: string[], sections: Map<string, ExplainBook[]>): ExplainBook[] {
  const books: ExplainBook[] = [];
  for (const fn of functions) {
    for (const book of sections.get(fn) ?? []) {
      if (!books.some((b) => b.url === book.url)) {
        books.push(book);
      }
    }
  }
  return books.slice(0, MAX_BOOKS_PER_ROW);
}

/** The run's output as text: the console and table previews, without plot links. */
export function outputText(execution: {
  markdown?: string | null;
  stdout?: string | null;
}): string {
  const text = (execution.markdown || execution.stdout || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .trim();
  return text.length > MAX_OUTPUT_CHARS
    ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (output cut)`
    : text;
}

const ROW_SCHEMA = {
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          decision: { type: 'string' },
          first_line: { type: 'integer' },
          last_line: { type: 'integer' },
          functions: { type: 'array', items: { type: 'string' } },
          check: { type: 'string' },
        },
        required: ['decision', 'first_line', 'last_line', 'functions', 'check'],
        additionalProperties: false,
      },
    },
  },
  required: ['rows'],
  additionalProperties: false,
};

const SYSTEM = `You list the analysis decisions in one R cell of a bioinformatics note, so that the user can judge them with their own expertise. You see the code and its output only, not why it was written.

Give one row for each choice the result depends on: the test or model, transformation or normalisation, filtering, rarefaction, agglomeration level, covariates and formula, multiple-testing correction, thresholds and cut-offs, and which assay or subset of the data is used. Leave out loading, printing, accessors, plotting and formatting.

Each row has:
- decision: what the code does, as a short plain phrase with the values it uses (for example "Wilcoxon test per genus, 84 tests" or "CLR transform with pseudocount 1").
- first_line and last_line: the line numbers of the code that makes the decision.
- functions: the R functions called on those lines that make it, as named in the code, without a package prefix. For a step the code leaves out, name the call whose result lacks it.
- check: the assumption to check or the alternative the user may weigh, in one short sentence, without a verdict. Empty when there is nothing to check.

Report only what the code and its output show; do not guess at intent. Return no rows when the cell makes no analysis decision. At most ${MAX_ROWS} rows. Use British spelling.`;

export function buildPrompt(lines: string[], output: string, flagged: boolean): ExplainPrompt {
  const width = String(lines.length).length;
  const numbered = lines.map((line, i) => `${String(i + 1).padStart(width)}| ${line}`).join('\n');
  const flagNote = flagged
    ? '\n\nOmicsBase already reports that no multiple-testing correction was found; do not add a row for that.'
    : '';
  return {
    system: SYSTEM + flagNote,
    user: `Code, with line numbers:\n\n\`\`\`r\n${numbered}\n\`\`\`\n\nOutput:\n\n\`\`\`\n${output || '(no output)'}\n\`\`\``,
    schema: ROW_SCHEMA,
  };
}

function unavailable(): ExplainError {
  return new ExplainError('Explain is unavailable right now', 503, 'unavailable');
}

/** The model's rows; anything other than the requested JSON counts as a failed call. */
export function parseRows(text: string): unknown[] {
  try {
    const parsed = JSON.parse(text) as { rows?: unknown };
    if (Array.isArray(parsed?.rows)) {
      return parsed.rows;
    }
  } catch {
    // reported below
  }
  throw unavailable();
}

/** One Messages API request with structured output, on OmicsBase's Anthropic key. */
export function createAnthropicCompletion(
  apiKey: string,
  model: string = EXPLAIN_MODEL,
): ExplainCompletion {
  const client = new Anthropic({ apiKey });
  return async ({ system, user, schema }) => {
    const response = await client.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      system,
      messages: [{ role: 'user', content: user }],
      output_config: { format: { type: 'json_schema', schema } },
    });
    if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
      throw unavailable();
    }
    const text = response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    return {
      text,
      model: response.model || model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  };
}

export interface Explainer {
  explainExecution: (input: ExplainInput) => Promise<Explanation>;
}

export function createExplainer(deps: ExplainDependencies): Explainer {
  const { NoteCellExecution, NoteCellRevision } = deps.models;
  const now = deps.now ?? (() => new Date());

  /** The cell run's explanation: the stored one, or a new one made with one model call. */
  async function explainExecution({
    conversationId,
    userId,
    cellId,
    executionId,
  }: ExplainInput): Promise<Explanation> {
    const execution = await NoteCellExecution.findOne({
      _id: executionId,
      cellId,
      conversationId,
      user: userId,
    }).lean();
    if (!execution) {
      throw new NoteError('Execution not found', 404);
    }
    if (execution.explanation) {
      return execution.explanation;
    }
    const revision =
      execution.status === 'completed' && !execution.error && execution.bookRefs
        ? await NoteCellRevision.findOne({ _id: execution.revisionId, cellId }).lean()
        : null;
    const code = revision?.content ?? '';
    if (!code.trim()) {
      throw new ExplainError('This cell has no analysis to explain', 409, 'not_explainable');
    }
    const { billing } = deps;
    if (billing.balance?.enabled && ((await deps.findBalance(userId))?.tokenCredits ?? 0) <= 0) {
      throw new ExplainError('Not enough balance to explain this cell', 402, 'no_balance');
    }

    const lines = code.replace(/\r\n?/g, '\n').split('\n');
    const output = outputText(execution);
    const flag = multipleTestingFlag(lines, output);
    let completion: ExplainCompletionResult;
    try {
      completion = await deps.complete(buildPrompt(lines, output, flag != null));
    } catch (error) {
      if (error instanceof ExplainError) {
        throw error;
      }
      logger.warn('[notes] Explain call failed', getSafeErrorMetadata(error));
      throw unavailable();
    }
    await deps.spendTokens(
      {
        ...billing,
        user: userId,
        conversationId,
        model: completion.model,
        context: 'note_explain',
      },
      { promptTokens: completion.inputTokens, completionTokens: completion.outputTokens },
    );

    const checked = checkRows(parseRows(completion.text), lines);
    const sections = bookSections(execution.bookRefs);
    const rows = [...(flag ? [flag] : []), ...checked.rows]
      .map((row) => ({ ...row, books: booksFor(row.functions, sections) }))
      .sort((a, b) => a.firstLine - b.firstLine || a.lastLine - b.lastLine);
    const explanation: Explanation = {
      rows,
      dropped: checked.dropped,
      model: completion.model,
      createdAt: now(),
    };
    await NoteCellExecution.updateOne({ _id: execution._id }, { $set: { explanation } });
    return explanation;
  }

  return { explainExecution };
}
