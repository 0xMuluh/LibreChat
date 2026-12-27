import { useContext } from 'react';
import { useAtom } from 'jotai';
import { Button } from '@librechat/client';
import { ArrowUpRight, LoaderCircle, MessageSquareCode } from 'lucide-react';
import type { ReactNode } from 'react';
import { ReviewSlotContext, openReviewAtom, useReviewCalls } from './state';
import { useNoteReviews } from '~/data-provider/Notes/reviewsApi';
import { useMessageContext, useShareContext } from '~/Providers';
import { parseReviewHeader, repositoryOf } from './text';
import { noteConversationId } from '../conversation';
import { useLocalize } from '~/hooks';

/** A note has an id of its own only once it is saved. */
const isSaved = (id: string | null | undefined): id is string =>
  !!id && id !== 'new' && id !== 'PENDING';

/**
 * The call that starts a code review, or adds comments to one, with the way to open it. A call
 * that did neither is drawn as any other tool (`fallback`), which shows what went wrong. Later
 * calls of the same reply on the same review draw nothing: the first card counts them in.
 */
export function ReviewToolCall({
  name,
  args,
  output,
  running,
  fallback,
}: {
  name: string;
  args: unknown;
  output?: string | null;
  /** The call is still in flight. */
  running: boolean;
  fallback: ReactNode;
}) {
  const localize = useLocalize();
  const share = useShareContext();
  const { conversationId: messageConvoId, messageId, partIndex } = useMessageContext();
  const conversationId = noteConversationId(messageConvoId, share);
  const hasSlot = useContext(ReviewSlotContext);
  const [open, setOpen] = useAtom(openReviewAtom);
  const header = parseReviewHeader(output);
  const isStart = name.includes('start_code_review');
  const { data } = useNoteReviews(conversationId ?? '', header !== null && isSaved(conversationId));
  const { isFirst, isAdding, added } = useReviewCalls({
    messageId,
    index: partIndex ?? 0,
    reviewId: header?.reviewId ?? null,
    added: header?.added ?? 0,
    adding: running && !header && !isStart,
  });

  if (!header && !running) {
    return <>{fallback}</>;
  }
  if (!isFirst) {
    return null;
  }

  const review = data?.reviews.find(({ id }) => id === header?.reviewId);
  const repository = review?.repository ?? repositoryOf(args);
  const isOpen = header !== null && open?.reviewId === header.reviewId;
  let status = localize(isStart ? 'com_ui_note_review_reading' : 'com_ui_note_review_adding');
  if (header && isAdding) {
    status = localize('com_ui_note_review_adding');
  } else if (header && !isStart) {
    status = localize('com_ui_note_review_added', { count: added });
  } else if (header) {
    // Nothing is said of the number until it is known.
    status = review ? localize('com_ui_note_review_count', { count: review.counts.comments }) : '';
  }

  return (
    <div
      data-testid="note-review-card"
      className="border-border-light bg-surface-secondary text-text-primary my-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border p-3"
    >
      <MessageSquareCode className="text-status-info size-5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-40">
        <div className="truncate text-sm font-medium" title={repository ?? undefined}>
          {repository ?? localize('com_ui_note_review')}
        </div>
        <div
          role="status"
          className="text-text-secondary flex min-h-4 items-center gap-1.5 text-xs"
        >
          {(!header || isAdding) && (
            <LoaderCircle className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
          )}
          {status}
        </div>
      </div>
      {header && hasSlot && isSaved(conversationId) && (
        <Button
          size="xs"
          type="button"
          variant="outline"
          aria-expanded={isOpen}
          onClick={() => setOpen(isOpen ? null : { conversationId, reviewId: header.reviewId })}
        >
          {localize(isOpen ? 'com_ui_note_review_close' : 'com_ui_note_review_open')}
          {!isOpen && <ArrowUpRight className="size-3 rtl:-scale-x-100" aria-hidden="true" />}
        </Button>
      )}
    </div>
  );
}
