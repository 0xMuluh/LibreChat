import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import type {
  NoteReview,
  ReviewMark,
  ReviewFile,
  ReviewComment,
  ReviewCommentType,
} from '~/data-provider/Notes/reviewsApi';
import type { LocalizeFunction } from '~/common';

type LabelKey = Parameters<LocalizeFunction>[0];

export const TYPE_LABELS: Record<ReviewCommentType, LabelKey> = {
  fix: 'com_ui_note_review_type_fix',
  mia: 'com_ui_note_review_type_mia',
  check: 'com_ui_note_review_type_check',
  gap: 'com_ui_note_review_type_gap',
};

export const MARK_LABELS: Record<ReviewMark, LabelKey> = {
  right: 'com_ui_note_review_mark_right',
  wrong: 'com_ui_note_review_mark_wrong',
  not_worth_saying: 'com_ui_note_review_mark_not_worth_saying',
};

/** Only the first line of an output counts, since the code a review quotes may hold the same text. */
const HEADER =
  /^\s*<!--\s*noteReview\s+reviewId=([\w-]+)(?:\s+added=(\d+))?(?:\s+refused=(\d+))?\s*-->/;

export function parseReviewHeader(output?: string | null) {
  const match = HEADER.exec(output ?? '');
  return match ? { reviewId: match[1], added: Number(match[2] ?? 0) } : null;
}

/** Text without the line that names the review for the app. */
export const withoutReviewHeader = (text: string) =>
  text.replace(/<!--\s*noteReview\b.*?-->\n?/g, '');

/** Whether a tool call starts a code review or comments on one, whatever its server prefix. */
export const isReviewToolCall = (name?: string | null) =>
  /start_code_review|add_review_comments/.test(name ?? '');

/** The `owner/name` a review was asked for, also while the arguments are still arriving. */
export function repositoryOf(args: unknown): string | null {
  const text = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  const asked = /"repository"\s*:\s*"([^"\\]+)"/.exec(text)?.[1].trim() ?? '';
  const parts =
    /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/.exec(
      asked,
    );
  return parts ? `${parts[1]}/${parts[2]}` : null;
}

export const shortCommit = (commit: string) => commit.slice(0, 7);

type Source = Pick<NoteReview, 'repository' | 'commit'>;

export const commitUrl = ({ repository, commit }: Source) =>
  `https://github.com/${repository}/tree/${commit}`;

/** The files GitHub shows as a page, where only the plain view has line numbers. */
const RENDERED = /\.[rq]md$/i;

/** A file on GitHub at the commit that was reviewed, at the given lines if any. */
export function fileUrl(
  { repository, commit }: Source,
  path: string,
  from?: number | null,
  to?: number | null,
): string {
  const file = path.split('/').map(encodeURIComponent).join('/');
  const end = to != null && to !== from ? `-L${to}` : '';
  const view = RENDERED.test(path) ? '?plain=1' : '';
  const lines = from != null ? `${view}#L${from}${end}` : '';
  return `https://github.com/${repository}/blob/${commit}/${file}${lines}`;
}

/** The address if it is an https one; parentheses are encoded, as they end a markdown link. */
export function safeLink(link?: string | null): string | null {
  try {
    const url = new URL(link ?? '');
    return url.protocol === 'https:' ? url.href.replace(/\(/g, '%28').replace(/\)/g, '%29') : null;
  } catch {
    return null;
  }
}

/** The languages of a script by its file ending: for Monaco, and for a markdown code block. */
const LANGUAGES: Record<string, [editor: string, block: string]> = {
  r: ['r', 'r'],
  rmd: ['markdown', 'r'],
  qmd: ['markdown', 'r'],
  rnw: ['plaintext', 'r'],
  py: ['python', 'python'],
  smk: ['python', 'python'],
  snakefile: ['python', 'python'],
  sh: ['shell', 'bash'],
  jl: ['julia', 'julia'],
  nf: ['plaintext', 'groovy'],
};

export function languagesOf(path: string): [editor: string, block: string] {
  return LANGUAGES[path.split(/[./]/).pop()?.toLowerCase() ?? ''] ?? ['plaintext', ''];
}

/** The file a comment is shown in; null for the whole repository, or a file the review lacks. */
export function placeOf(comment: ReviewComment, files: ReviewFile[]): string | null {
  return files.some(({ path }) => path === comment.path) ? comment.path : null;
}

/** The comments shown at one place, in the order of their lines. */
export function commentsAt(
  comments: ReviewComment[],
  files: ReviewFile[],
  place: string | null,
): ReviewComment[] {
  return comments
    .filter((comment) => placeOf(comment, files) === place)
    .sort((a, b) => (a.toLine ?? 0) - (b.toLine ?? 0) || (a.fromLine ?? 0) - (b.fromLine ?? 0));
}

export function progress(comments: ReviewComment[]) {
  const kept = comments.filter(({ removed }) => !removed);
  return { total: kept.length, marked: kept.filter(({ mark }) => mark).length };
}

export function linesLabel(
  localize: LocalizeFunction,
  from: number | null,
  to: number | null,
): string {
  if (from == null) {
    return '';
  }
  return to == null || to === from
    ? localize('com_ui_note_review_line', { 0: from })
    : localize('com_ui_note_review_lines', { 0: from, 1: to });
}

/** The commented lines of a file. */
export function codeAt(file: ReviewFile | undefined, from: number | null, to: number | null) {
  return file && from != null
    ? file.content
        .split('\n')
        .slice(from - 1, to ?? from)
        .join('\n')
    : '';
}

/** The code of a markdown text, blocks and spans, as start and end offsets. */
function codeIn(node: Nodes): Array<[start: number, end: number]> {
  if (node.type === 'code' || node.type === 'inlineCode') {
    return [[node.position?.start.offset ?? 0, node.position?.end.offset ?? 0]];
  }
  return 'children' in node ? (node.children as Nodes[]).flatMap(codeIn) : [];
}

/** Escapes what would be HTML or an image, `<img` and `![`. */
const escapeMarkup = (text: string) =>
  text.replace(/<(?=[a-z!/?])/gi, '&lt;').replace(/!\[/g, '!\\[');

/** Markdown in which HTML and images outside of code are only text, as the panel shows neither. */
function withoutMarkup(markdown: string): string {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  let text = '';
  let end = 0;
  for (const [from, to] of codeIn(tree)) {
    text += escapeMarkup(markdown.slice(end, from)) + markdown.slice(from, to);
    end = to;
  }
  text += escapeMarkup(markdown.slice(end));
  // A backtick in a tag that is now text can begin code, which leaves other text outside of it.
  return text === markdown ? text : withoutMarkup(text);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A code block whose fence is longer than any run of backticks in the code. */
function codeBlock(code: string, language: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}`;
}

function commentMarkdown(
  comment: ReviewComment,
  review: NoteReview,
  localize: LocalizeFunction,
): string {
  const { type, title, why, path, fromLine, toLine, replacement, link, linkTitle } = comment;
  const label = linesLabel(localize, fromLine, toLine);
  const lines = path && label ? `[${label}](${fileUrl(review, path, fromLine, toLine)})` : '';
  const orphan = path && placeOf(comment, review.files) === null ? `\`${path}\`` : '';
  const address = safeLink(link);
  const linkText = oneLine(linkTitle || address || '').replace(/[[\]]/g, '\\$&');
  return [
    `### ${oneLine(title)}`,
    [`**${localize(TYPE_LABELS[type])}**`, orphan, lines].filter(Boolean).join(' · '),
    why.trim(),
    replacement != null &&
      `${localize('com_ui_note_review_suggested')}:\n\n${codeBlock(replacement, languagesOf(path ?? '')[1])}`,
    address && `[${linkText}](${address})`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The review as markdown for the authors: by file, without marks and removed comments. */
export function reviewMarkdown(
  review: NoteReview,
  comments: ReviewComment[],
  localize: LocalizeFunction,
): string {
  const kept = comments.filter(({ removed }) => !removed);
  const sections = [
    `# ${localize('com_ui_note_review_title', { 0: review.repository })}`,
    `${localize('com_ui_note_review_commit')} [${shortCommit(review.commit)}](${commitUrl(review)})`,
  ];
  for (const place of [...review.files.map(({ path }) => path), null]) {
    const here = commentsAt(kept, review.files, place);
    if (here.length > 0) {
      sections.push(
        `## ${place === null ? localize('com_ui_note_review_whole') : `\`${place}\``}`,
        ...here.map((comment) => commentMarkdown(comment, review, localize)),
      );
    }
  }
  return withoutMarkup(`${sections.join('\n\n')}\n`);
}
