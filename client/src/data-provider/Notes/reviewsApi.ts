import { useEffect, useRef } from 'react';
import { request } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

export type ReviewCommentType = 'fix' | 'mia' | 'bioc' | 'check' | 'gap';
export type ReviewMark = 'right' | 'wrong' | 'not_worth_saying';

export type ReviewFile = {
  path: string;
  language: string;
  content: string;
  lines: number;
};

export type NoteReview = {
  id: string;
  /** `owner/name`. */
  repository: string;
  url: string;
  ref: string;
  commit: string;
  files: ReviewFile[];
  skipped: Array<{ path: string; reason: string }>;
  createdAt?: string;
};

export type ReviewComment = {
  id: string;
  reviewId: string;
  author: 'agent' | 'person';
  type: ReviewCommentType;
  /** Null for a comment on the whole repository. */
  path: string | null;
  fromLine: number | null;
  toLine: number | null;
  quote: string | null;
  title: string;
  why: string;
  replacement: string | null;
  link: string | null;
  linkTitle: string | null;
  /** Left out, with `removed`, when the review is read through a share. */
  mark?: ReviewMark | null;
  removed?: boolean;
  edited?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export type ReviewSummary = Pick<NoteReview, 'id' | 'repository' | 'commit' | 'createdAt'> & {
  /** Without the removed ones; `marked` is left out in a share. */
  counts: { comments: number; marked?: number };
};

export type ReviewData = { review: NoteReview; comments: ReviewComment[] };

/** The part of a comment a person writes. */
export type ReviewCommentContent = Pick<
  ReviewComment,
  'type' | 'title' | 'why' | 'replacement' | 'link' | 'linkTitle' | 'fromLine' | 'toLine'
>;
export type ReviewCommentChange = Partial<ReviewCommentContent> & {
  mark?: ReviewMark | null;
  removed?: boolean;
};
export type NewReviewComment = ReviewCommentContent & { path: string | null };

const base = (conversationId: string) => `/api/notes/${encodeURIComponent(conversationId)}/reviews`;
const comments = (conversationId: string, reviewId: string) =>
  `${base(conversationId)}/${encodeURIComponent(reviewId)}/comments`;

export const reviewsApi = {
  list: (conversationId: string) =>
    request.get(base(conversationId)) as Promise<{ reviews: ReviewSummary[] }>,

  get: (conversationId: string, reviewId: string) =>
    request.get(`${base(conversationId)}/${encodeURIComponent(reviewId)}`) as Promise<ReviewData>,

  addComment: (conversationId: string, reviewId: string, comment: NewReviewComment) =>
    request.post(comments(conversationId, reviewId), comment) as Promise<ReviewComment>,

  changeComment: (
    conversationId: string,
    reviewId: string,
    commentId: string,
    change: ReviewCommentChange,
  ) =>
    request.patch(
      `${comments(conversationId, reviewId)}/${encodeURIComponent(commentId)}`,
      change,
    ) as Promise<ReviewComment>,
};

const reviewKey = (conversationId: string, reviewId: string) => [
  'noteReview',
  conversationId,
  reviewId,
];

const listKey = (conversationId: string) => ['noteReviews', conversationId];

/** How often an open review is looked at again while the agent may still be adding comments. */
const LIVE_MS = 4000;

/** The reviews of a note, without their files. */
export function useNoteReviews(conversationId: string, enabled: boolean, live = false) {
  return useQuery(listKey(conversationId), () => reviewsApi.list(conversationId), {
    enabled,
    refetchInterval: live ? LIVE_MS : false,
  });
}

/**
 * One review with its files and comments. `live`: the agent's reply is still being written. The
 * short list is read meanwhile, and the review with all its files only when a comment was added.
 */
export function useNoteReview(conversationId: string, reviewId: string, live: boolean) {
  const query = useQuery(reviewKey(conversationId, reviewId), () =>
    reviewsApi.get(conversationId, reviewId),
  );
  const { data, refetch } = query;
  const { data: list, dataUpdatedAt } = useNoteReviews(conversationId, live, live);
  const listed = list?.reviews.find(({ id }) => id === reviewId)?.counts.comments;
  const shown = useRef<number>();
  shown.current = data?.comments.filter(({ removed }) => !removed).length;
  useEffect(() => {
    if (live && listed != null && shown.current != null && listed !== shown.current) {
      void refetch({ cancelRefetch: false });
    }
  }, [live, listed, dataUpdatedAt, refetch]);

  const wasLive = useRef(live);
  useEffect(() => {
    // The last comments may have been added after the last read.
    if (wasLive.current && !live) {
      void refetch();
    }
    wasLive.current = live;
  }, [live, refetch]);
  return query;
}

function withComment(data: ReviewData | undefined, comment: ReviewComment) {
  if (!data) {
    return data;
  }
  const known = data.comments.some(({ id }) => id === comment.id);
  return {
    ...data,
    comments: known
      ? data.comments.map((one) => (one.id === comment.id ? comment : one))
      : [...data.comments, comment],
  };
}

/** Stops a read begun before a change, which does not know it. Answers whether there was one. */
async function stopRead(client: QueryClient, key: string[]): Promise<boolean> {
  const isReading = client.isFetching(key) > 0;
  await client.cancelQueries(key);
  return isReading;
}

export function useAddReviewComment(conversationId: string, reviewId: string) {
  const client = useQueryClient();
  const key = reviewKey(conversationId, reviewId);
  return useMutation(
    (comment: NewReviewComment) => reviewsApi.addComment(conversationId, reviewId, comment),
    {
      onSuccess: async (saved) => {
        const wasReading = await stopRead(client, key);
        client.setQueryData<ReviewData>(key, (data) => withComment(data, saved));
        if (wasReading) {
          void client.invalidateQueries(key);
        }
        void client.invalidateQueries(listKey(conversationId));
      },
    },
  );
}

/** The changes of one comment that are under way. */
type Pending = {
  running: number;
  /** The comment as the server last gave it, to show when no change is running any more. */
  saved?: ReviewComment;
  /** A read was stopped or a change failed, so the review is read again at the end. */
  isStale: boolean;
  /** The last request. They go one after another, so that the last change is the one kept. */
  turn: Promise<unknown>;
};
const pending = new Map<string, Pending>();

/**
 * Changes one comment. A mark or a removal shows at once, and is taken back if saving fails;
 * `onFail` hears of it also when the comment is no longer on the page.
 */
export function useChangeReviewComment(
  conversationId: string,
  reviewId: string,
  commentId: string,
  onFail: (error: unknown) => void,
) {
  const client = useQueryClient();
  const key = reviewKey(conversationId, reviewId);
  const put = (comment: ReviewComment) =>
    client.setQueryData<ReviewData>(key, (data) => withComment(data, comment));
  const showsAtOnce = ({ mark, removed }: ReviewCommentChange) =>
    mark !== undefined || removed !== undefined;

  return useMutation(
    (change: ReviewCommentChange) => {
      const entry = pending.get(commentId);
      const send = async () => {
        const saved = await reviewsApi.changeComment(conversationId, reviewId, commentId, change);
        if (entry) {
          entry.saved = saved;
        }
        return saved;
      };
      const turn = entry ? entry.turn.then(send, send) : send();
      if (entry) {
        entry.turn = turn;
      }
      return turn;
    },
    {
      onMutate: async (change) => {
        const entry: Pending = pending.get(commentId) ?? {
          running: 0,
          isStale: false,
          turn: Promise.resolve(),
        };
        entry.running += 1;
        pending.set(commentId, entry);
        if (!showsAtOnce(change)) {
          return entry;
        }
        const wasReading = await stopRead(client, key);
        entry.isStale ||= wasReading;
        const before = client
          .getQueryData<ReviewData>(key)
          ?.comments.find(({ id }) => id === commentId);
        if (before) {
          entry.saved ??= before;
          put({ ...before, ...change });
        }
        return entry;
      },
      onError: (error, change) => {
        if (showsAtOnce(change)) {
          onFail(error);
        }
      },
      onSettled: async (_saved, error, change, entry) => {
        if (!entry) {
          return;
        }
        const wasReading = await stopRead(client, key);
        entry.isStale ||= wasReading || error != null;
        entry.running -= 1;
        if (entry.running === 0) {
          pending.delete(commentId);
          if (entry.saved) {
            put(entry.saved);
          }
          if (entry.isStale) {
            void client.invalidateQueries(key);
          }
        }
        if (change.removed !== undefined) {
          void client.invalidateQueries(listKey(conversationId));
        }
      },
    },
  );
}
