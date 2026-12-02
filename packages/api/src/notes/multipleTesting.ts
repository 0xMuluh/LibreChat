/** Several p-values and no correction: the check the agent reads after an R cell runs. */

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

/** Where the bracket opened at `open` closes; the end of the code when it never does. */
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
 * The test and model functions behind several unadjusted p-values: tests on two or more lines,
 * or a test or model fit inside a loop or apply call, with no adjusting call or adjusted-p name
 * in the code or its output. Empty when there is nothing to correct.
 */
export function uncorrectedTests(code: string, output: string): string[] {
  const text = code.split('\n').map(codePart).join('\n');
  const lineOf = (index: number) => text.slice(0, index).split('\n').length;
  const calls = Array.from(text.matchAll(CALL), (match) => ({
    name: match[1],
    index: match.index ?? 0,
  }));
  const spans = repeatedSpans(text);
  const inside = (index: number) => spans.some(([from, to]) => index > from && index < to);
  const tests = calls.filter((call) => TESTS.has(call.name));
  const repeated = calls.filter(
    (call) => (TESTS.has(call.name) || MODELS.has(call.name)) && inside(call.index),
  );
  const testLines = new Set(tests.map((call) => lineOf(call.index)));
  const adjusted =
    calls.some((call) => ADJUSTING.has(call.name)) ||
    ADJUSTED_NAME.test(text) ||
    ADJUSTED_NAME.test(output);
  if ((testLines.size < 2 && repeated.length === 0) || adjusted) {
    return [];
  }
  return Array.from(new Set([...tests, ...repeated].map((call) => call.name)));
}

/** What the agent reads after the cell's result when its p-values are not adjusted. */
export function multipleTestingNote(code: string, output: string): string {
  const functions = uncorrectedTests(code, output);
  if (functions.length === 0) {
    return '';
  }
  const names = functions.map((name) => `${name}()`).join(', ');
  return (
    `\n\nMultiple testing: this cell gives several p-values from ${names} and none is adjusted. ` +
    'Adjust them (e.g. p.adjust(method = "BH")) and rerun the cell with its cell_id and its ' +
    'updated choices, or say in your reply why no correction is needed.'
  );
}
