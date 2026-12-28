import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type {
  NoteReview,
  ReviewMark,
  ReviewFile,
  SkippedFile,
  NoteReviewComment,
  ReviewCommentType,
  ReviewCommentContent,
} from './contracts';
import type { ReviewLimits } from './mcp';
import { fileLines } from './reviewGithub';
import { toId } from './serialization';
import { NoteError } from './errors';

const TYPES: readonly unknown[] = [
  'fix',
  'mia',
  'bioc',
  'check',
  'gap',
] satisfies ReviewCommentType[];
const MARKS: readonly unknown[] = ['right', 'wrong', 'not_worth_saying'] satisfies ReviewMark[];

const TITLE_CHARS = 200;
const WHY_CHARS = 4000;
const LINK_CHARS = 2000;
const QUOTE_CHARS = 5000;
const REPLACEMENT_CHARS = 20000;

const CONTENT_FIELDS = [
  'type',
  'title',
  'why',
  'replacement',
  'link',
  'linkTitle',
  'fromLine',
  'toLine',
] as const satisfies readonly (keyof ReviewCommentContent)[];

export interface ReviewModels {
  NoteReview: Model<NoteReview>;
  NoteReviewComment: Model<NoteReviewComment>;
}

export interface SerializedReview {
  id: string;
  repository: string;
  url: string;
  ref: string;
  commit: string;
  files: ReviewFile[];
  skipped: SkippedFile[];
  createdAt?: Date;
}

export interface SerializedReviewComment extends ReviewCommentContent {
  id: string;
  reviewId: string;
  author: NoteReviewComment['author'];
  path: string | null;
  quote: string | null;
  /** Left out for the viewer of a shared note. */
  mark?: ReviewMark | null;
  removed: boolean;
  /** A person changed what the agent wrote. */
  edited: boolean;
  createdAt?: Date;
  /** Left out for the viewer of a shared note. */
  updatedAt?: Date;
}

export interface ReviewSummary {
  id: string;
  repository: string;
  commit: string;
  createdAt?: Date;
  /** Comments that are not removed; `marked` is left out for the viewer of a shared note. */
  counts: { comments: number; marked?: number };
}

/** A comment as given, by the agent or the page; nothing in it is trusted. */
export type ReviewCommentInput = Partial<
  Record<keyof ReviewCommentContent | 'path' | 'quote', unknown>
>;
/** A comment whose fields and lines were checked against the stored file. */
export type CheckedReviewComment = ReviewCommentContent & Pick<NoteReviewComment, 'path' | 'quote'>;
type StoredComment = NoteReviewComment & { _id: Types.ObjectId };

const refuse = (message: string) => new NoteError(message, 400);

/** The id as a query takes it; anything but a 24-digit hex text is no id. */
export function objectId(id: unknown): Types.ObjectId | null {
  return typeof id === 'string' && /^[0-9a-f]{24}$/i.test(id) ? new Types.ObjectId(id) : null;
}

const squeeze = (text: string) => text.trim().replace(/\s+/g, ' ');

function readText(value: unknown, name: string, limit: number): string | null {
  if (value == null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw refuse(`${name} must be text.`);
  }
  if (value.length > limit) {
    throw refuse(`${name} is longer than ${limit} characters.`);
  }
  return value.trim() ? value.replace(/\r\n?/g, '\n') : null;
}

function readLine(value: unknown, name: string): number | null {
  if (value == null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw refuse(`${name} must be a whole number.`);
  }
  return value;
}

function readLink(value: unknown): string | null {
  const link = readText(value, 'The link', LINK_CHARS);
  if (!link) {
    return null;
  }
  try {
    const url = new URL(link.trim());
    if (url.protocol === 'https:' && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    // Answered below.
  }
  throw refuse('The link must be an https address.');
}

/** The quoted line as the file has it; a refusal says where else in the file it is. */
function findQuote(quote: string, path: string, lines: string[], from: number, to: number): string {
  const wanted = squeeze(quote);
  const inside = lines.slice(from - 1, to).find((line) => squeeze(line) === wanted);
  if (inside != null) {
    return inside;
  }
  const elsewhere = lines.flatMap((line, index) => (squeeze(line) === wanted ? [index + 1] : []));
  const range = from === to ? `line ${from}` : `lines ${from}-${to}`;
  if (elsewhere.length === 1) {
    throw refuse(`The quote is not in ${range} of ${path}. It is line ${elsewhere[0]}.`);
  }
  throw refuse(
    elsewhere.length > 1
      ? `The quote is not in ${range} of ${path}; it is on ${elsewhere.length} other lines.`
      : `The quote is not the text of one of ${range} of ${path}. Read the lines again and copy the first one exactly.`,
  );
}

/**
 * Checks a comment against the review's files. The agent has to quote a commented line, which
 * shows that it means these lines; for a person the server takes the text from the file.
 */
export function checkReviewComment(
  input: ReviewCommentInput,
  linesOf: (path: string) => string[] | null,
  { quoted }: { quoted: boolean },
): CheckedReviewComment {
  if (!TYPES.includes(input.type)) {
    throw refuse(`The type must be one of ${TYPES.join(', ')}.`);
  }
  const type = input.type as ReviewCommentType;
  const title = readText(input.title, 'The title', TITLE_CHARS);
  const why = readText(input.why, 'The reason (why)', WHY_CHARS);
  if (!title || !why) {
    throw refuse('A comment needs a title and a reason (why).');
  }
  const path = readText(input.path, 'The path', 1000);
  const fromLine = readLine(input.fromLine, 'The first line');
  const toLine = readLine(input.toLine, 'The last line');
  const replacement = readText(input.replacement, 'The replacement', REPLACEMENT_CHARS);
  const link = readLink(input.link);
  const content = {
    type,
    title: squeeze(title),
    why: why.trim(),
    // Whole lines: their indent stays, line ends after the last one do not.
    replacement: replacement?.trimEnd() ?? null,
    link,
    linkTitle: link
      ? (readText(input.linkTitle, 'The link title', TITLE_CHARS)?.trim() ?? null)
      : null,
  };

  if (!path) {
    if (type === 'fix' || type === 'mia' || type === 'bioc') {
      throw refuse(`A comment of type ${type} needs a path, its first and last line and a quote.`);
    }
    if (fromLine != null || toLine != null || replacement) {
      throw refuse('Lines and a replacement need the path of their file.');
    }
    return { ...content, path: null, fromLine: null, toLine: null, quote: null };
  }

  const lines = linesOf(path);
  if (!lines) {
    throw refuse('This review has no file with that path. Use a path as the review lists it.');
  }
  if (fromLine == null || toLine == null) {
    throw refuse('A comment on a file needs its first and last line.');
  }
  if (fromLine < 1 || toLine < fromLine || toLine > lines.length) {
    throw refuse(
      `Lines ${fromLine}-${toLine} are not in ${path}, which has ${lines.length} lines.`,
    );
  }
  const quote = quoted ? readText(input.quote, 'The quote', QUOTE_CHARS) : null;
  if (quoted && !quote && (type === 'fix' || type === 'mia' || type === 'bioc')) {
    throw refuse(
      `A comment of type ${type} needs a quote: the first of its lines, copied exactly.`,
    );
  }
  return {
    ...content,
    path,
    fromLine,
    toLine,
    quote: quote
      ? findQuote(quote, path, lines, fromLine, toLine)
      : (lines.slice(fromLine - 1, toLine).find((line) => line.trim()) ?? null),
  };
}

/** Splits each file once, however many comments ask for it. */
export function linesByPath(files: ReviewFile[]): (path: string) => string[] | null {
  const split = new Map<string, string[]>();
  return (path) => {
    const file = files.find((stored) => stored.path === path);
    if (!file) {
      return null;
    }
    const lines = split.get(path) ?? fileLines(file.content);
    split.set(path, lines);
    return lines;
  };
}

function serializeReview(review: NoteReview & { _id: Types.ObjectId }): SerializedReview {
  return {
    id: toId(review),
    repository: review.repository,
    url: review.url,
    ref: review.ref,
    commit: review.commit,
    files: review.files.map(({ path, language, content, lines }) => ({
      path,
      language,
      content,
      lines,
    })),
    skipped: review.skipped.map(({ path, reason }) => ({ path, reason })),
    createdAt: review.createdAt,
  };
}

function serializeComment(comment: StoredComment, forViewer = false): SerializedReviewComment {
  return {
    id: toId(comment),
    reviewId: toId(comment.reviewId),
    author: comment.author,
    type: comment.type,
    path: comment.path,
    fromLine: comment.fromLine,
    toLine: comment.toLine,
    quote: comment.quote,
    title: comment.title,
    why: comment.why,
    replacement: comment.replacement,
    link: comment.link,
    linkTitle: comment.linkTitle,
    // A mark changes `updatedAt` too, so a viewer gets neither.
    ...(!forViewer && { mark: comment.mark, updatedAt: comment.updatedAt }),
    removed: comment.removed,
    edited: comment.original != null,
    createdAt: comment.createdAt,
  };
}

export interface ReviewStore {
  /** The note's reviews, oldest first; for the viewer of a share only those it shows. */
  listReviews(
    conversationId: string,
    userId: string,
    shownTo?: { reviewIds: Set<string> },
  ): Promise<ReviewSummary[]>;
  /** `forViewer` leaves out what only the note's owner sees: marks and removed comments. */
  getReview(
    conversationId: string,
    userId: string,
    reviewId: string,
    options?: { forViewer?: boolean },
  ): Promise<{ review: SerializedReview; comments: SerializedReviewComment[] }>;
  addReviewComment(
    conversationId: string,
    userId: string,
    reviewId: string,
    body: unknown,
  ): Promise<SerializedReviewComment>;
  updateReviewComment(
    conversationId: string,
    userId: string,
    reviewId: string,
    commentId: string,
    body: unknown,
  ): Promise<SerializedReviewComment>;
}

function pick<T, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  const picked = {} as Pick<T, K>;
  for (const key of keys) {
    picked[key] = source[key];
  }
  return picked;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

export function createReviewStore(models: ReviewModels, limits: () => ReviewLimits): ReviewStore {
  const { NoteReview, NoteReviewComment } = models;

  function scopeOf(conversationId: string, userId: string, reviewId: string) {
    const _id = objectId(reviewId);
    if (!_id) {
      throw new NoteError('Review not found', 404);
    }
    return { _id, conversationId, user: userId };
  }

  async function listReviews(
    conversationId: string,
    userId: string,
    shownTo?: { reviewIds: Set<string> },
  ): Promise<ReviewSummary[]> {
    const note = { conversationId, user: userId };
    const reviews = await NoteReview.find({
      ...note,
      ...(shownTo && { _id: { $in: [...shownTo.reviewIds] } }),
    })
      .sort({ _id: 1 })
      .select('repository commit createdAt')
      .lean();
    const comments = await NoteReviewComment.find({
      ...note,
      reviewId: { $in: reviews.map((review) => review._id) },
      removed: false,
    })
      .select('reviewId mark')
      .lean();
    return reviews.map((review) => {
      const own = comments.filter((comment) => toId(comment.reviewId) === toId(review));
      return {
        id: toId(review),
        repository: review.repository,
        commit: review.commit,
        createdAt: review.createdAt,
        counts: {
          comments: own.length,
          ...(!shownTo && { marked: own.filter((comment) => comment.mark).length }),
        },
      };
    });
  }

  async function getReview(
    conversationId: string,
    userId: string,
    reviewId: string,
    { forViewer = false }: { forViewer?: boolean } = {},
  ) {
    const { _id, ...note } = scopeOf(conversationId, userId, reviewId);
    const [review, comments] = await Promise.all([
      NoteReview.findOne({ _id, ...note }).lean(),
      NoteReviewComment.find({ reviewId: _id, ...note, ...(forViewer && { removed: false }) })
        .sort({ _id: 1 })
        .lean(),
    ]);
    if (!review) {
      throw new NoteError('Review not found', 404);
    }
    return {
      review: serializeReview(review),
      comments: comments.map((comment) => serializeComment(comment, forViewer)),
    };
  }

  /** The lines of the one file a comment is on, without reading the review's other files. */
  async function readLines(scope: ReturnType<typeof scopeOf>, path: unknown) {
    const review = await NoteReview.findOne(scope)
      .select(typeof path === 'string' ? { files: { $elemMatch: { path } } } : '_id')
      .lean();
    if (!review) {
      throw new NoteError('Review not found', 404);
    }
    return linesByPath(review.files ?? []);
  }

  async function addReviewComment(
    conversationId: string,
    userId: string,
    reviewId: string,
    body: unknown,
  ) {
    const { _id, ...note } = scopeOf(conversationId, userId, reviewId);
    const input: ReviewCommentInput = asRecord(body);
    const linesOf = await readLines({ _id, ...note }, input.path);
    const checked = checkReviewComment(input, linesOf, { quoted: false });
    const { maxComments } = limits();
    if ((await NoteReviewComment.countDocuments({ reviewId: _id, ...note })) >= maxComments) {
      throw refuse(`A review holds at most ${maxComments} comments.`);
    }
    const comment = await NoteReviewComment.create({
      ...checked,
      ...note,
      reviewId: _id,
      author: 'person',
    });
    return serializeComment(comment.toObject());
  }

  /** The changed fields of a comment, checked together with those that stay. */
  async function changedContent(
    scope: ReturnType<typeof scopeOf>,
    comment: StoredComment,
    changes: Record<string, unknown>,
  ): Promise<Partial<CheckedReviewComment>> {
    const input: ReviewCommentInput = { path: comment.path };
    for (const field of CONTENT_FIELDS) {
      input[field] = changes[field] === undefined ? comment[field] : changes[field];
    }
    const linesOf = await readLines(scope, comment.path);
    const checked = checkReviewComment(input, linesOf, { quoted: false });
    const changed = CONTENT_FIELDS.filter((field) => checked[field] !== comment[field]);
    const moved = changed.includes('fromLine') || changed.includes('toLine');
    return { ...pick(checked, changed), ...(moved && { quote: checked.quote }) };
  }

  async function updateReviewComment(
    conversationId: string,
    userId: string,
    reviewId: string,
    commentId: string,
    body: unknown,
  ) {
    const { _id, ...note } = scopeOf(conversationId, userId, reviewId);
    const id = objectId(commentId);
    if (!id) {
      throw new NoteError('Comment not found', 404);
    }
    const filter = { _id: id, reviewId: _id, ...note };
    const comment = await NoteReviewComment.findOne(filter).lean();
    if (!comment) {
      throw new NoteError('Comment not found', 404);
    }

    const changes = asRecord(body);
    const { mark, removed } = changes;
    const hasContent = CONTENT_FIELDS.some((field) => changes[field] !== undefined);
    if (mark === undefined && removed === undefined && !hasContent) {
      throw refuse('Nothing to change.');
    }
    if (mark != null && !MARKS.includes(mark)) {
      throw refuse(`The mark must be one of ${MARKS.join(', ')}, or null.`);
    }
    if (removed !== undefined && typeof removed !== 'boolean') {
      throw refuse('removed must be true or false.');
    }
    const content = hasContent ? await changedContent({ _id, ...note }, comment, changes) : {};
    if (comment.author === 'agent' && !comment.original && Object.keys(content).length > 0) {
      const original: ReviewCommentContent = pick(comment, CONTENT_FIELDS);
      // Only the first change keeps it, also when two arrive together.
      await NoteReviewComment.updateOne({ ...filter, original: null }, { $set: { original } });
    }
    const updated = await NoteReviewComment.findOneAndUpdate(
      filter,
      {
        $set: {
          ...content,
          ...(mark !== undefined && {
            mark: mark as ReviewMark | null,
            markedAt: mark ? new Date() : null,
          }),
          ...(removed !== undefined && { removed }),
        },
      },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) {
      throw new NoteError('Comment not found', 404);
    }
    return serializeComment(updated);
  }

  return { listReviews, getReview, addReviewComment, updateReviewComment };
}

/**
 * Copies a note's reviews into a copy of the note, all of them or only `reviewIds`, and returns
 * the new id of each. Another person's copy has no marks, no removed comments and not what the
 * agent first wrote, as in the shared note it is made from. A comment the owner changed is a
 * person's there, so it is not taken for the agent's own words.
 */
export async function copyReviews(
  { NoteReview, NoteReviewComment }: ReviewModels,
  {
    sourceConversationId,
    sourceUserId,
    targetConversationId,
    targetUserId,
    reviewIds,
  }: {
    sourceConversationId: string;
    sourceUserId: string;
    targetConversationId: string;
    targetUserId: string;
    reviewIds?: string[];
  },
): Promise<Map<string, string>> {
  const source = { conversationId: sourceConversationId, user: sourceUserId };
  const target = { conversationId: targetConversationId, user: targetUserId };
  const own = sourceUserId === targetUserId;
  const copies = new Map<string, string>();
  const reviews = await NoteReview.find({
    ...source,
    ...(reviewIds && { _id: { $in: reviewIds } }),
  })
    .sort({ _id: 1 })
    .lean();
  for (const { _id, ...review } of reviews) {
    const comments = await NoteReviewComment.find({
      ...source,
      reviewId: _id,
      ...(!own && { removed: false }),
    })
      .sort({ _id: 1 })
      .lean();
    const copyId = new Types.ObjectId();
    await NoteReview.create({ ...review, ...target, _id: copyId });
    await NoteReviewComment.insertMany(
      comments.map(({ _id: _commentId, ...comment }) => ({
        ...comment,
        ...target,
        reviewId: copyId,
        ...(!own && {
          author: comment.original ? ('person' as const) : comment.author,
          mark: null,
          markedAt: null,
          original: null,
          updatedAt: comment.createdAt,
        }),
      })),
    );
    copies.set(String(_id), String(copyId));
  }
  return copies;
}

/** Puts the ids of copied reviews for the old ones wherever a copied message names them. */
export function renameReviews<T>(value: T, copies: Map<string, string>): T {
  const json = JSON.stringify(value);
  let renamed = json;
  for (const [id, copyId] of copies) {
    renamed = renamed?.split(id).join(copyId);
  }
  return renamed === json ? value : JSON.parse(renamed);
}
