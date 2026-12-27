import { createContext, useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import type { ReviewCommentType } from '~/data-provider/Notes/reviewsApi';

/** The code review in the side panel. */
export interface OpenReview {
  /** The note it belongs to; the share's id in a shared note. */
  conversationId: string;
  reviewId: string;
}
export const openReviewAtom = atom<OpenReview | null>(null);

/** Whether the page around has a side panel for a review, as a note and a shared note do. */
export const ReviewSlotContext = createContext(false);

/** A comment being written, as its fields hold it. */
export interface Draft {
  type: ReviewCommentType;
  title: string;
  why: string;
  replacement: string;
  link: string;
  linkTitle: string;
  fromLine: string;
  toLine: string;
  /** The line a new comment is written under, which stays while its line numbers are changed. */
  anchor: number;
  /** Something was typed, so only Cancel gives it up. */
  touched?: boolean;
  /** Its form was just asked for and takes the focus once. */
  focus?: boolean;
  /** It is on its way to the server, also while its form is not on the page. */
  saving?: boolean;
  /** Why it was not saved. */
  problem?: string;
}

/** The button of a comment that takes the focus once it is on the page. */
export type NextFocus = { id: string; button: 'edit' | 'undo' };

/**
 * Comments being written, by review and comment. Kept here so that another file, another panel
 * or a refresh of the review does not lose what was typed.
 */
export const draftsAtom = atom<Readonly<Record<string, Draft>>>({});

export const setDraftAtom = atom(null, (_get, set, key: string, draft: Draft | null) =>
  set(draftsAtom, ({ [key]: _old, ...others }) => (draft ? { ...others, [key]: draft } : others)),
);

/** One draft; what is typed in another one does not concern the reader of this one. */
export const useDraft = (key: string): Draft | undefined =>
  useAtomValue(useMemo(() => atom((get) => get(draftsAtom)[key]), [key]));

/** The key of a comment being changed, or of a new one on a file or the whole repository. */
export const draftKey = (reviewId: string, commentId: string) => `${reviewId}:${commentId}`;
export const newDraftKey = (reviewId: string, path: string | null) =>
  `${reviewId}:new:${path ?? ''}`;
