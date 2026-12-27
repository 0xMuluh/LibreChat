import { memo, useEffect, useId, useRef } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { useSetAtom } from 'jotai';
import { Button, useToastContext } from '@librechat/client';
import type { MutableRefObject } from 'react';
import type {
  ReviewMark,
  ReviewFile,
  ReviewComment,
  ReviewCommentType,
  ReviewCommentChange,
  ReviewCommentContent,
} from '~/data-provider/Notes/reviewsApi';
import type { NextFocus } from './state';
import { MARK_LABELS, TYPE_LABELS, codeAt, linesLabel, safeLink } from './text';
import { useChangeReviewComment } from '~/data-provider/Notes/reviewsApi';
import { draftKey, setDraftAtom, useDraft } from './state';
import Prose, { SafeLink } from './Prose';
import { failureText } from './failure';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import Form from './Form';

const TONES: Record<ReviewCommentType, string> = {
  fix: 'bg-status-error-subtle text-status-error',
  mia: 'bg-status-info-subtle text-status-info',
  check: 'bg-status-warning-subtle text-status-warning',
  gap: 'bg-status-neutral-subtle text-text-primary',
};

const MARKS: ReviewMark[] = ['right', 'wrong', 'not_worth_saying'];

/** The fields that differ from the comment as it is. */
function changed(comment: ReviewComment, content: ReviewCommentContent): ReviewCommentChange {
  return Object.fromEntries(
    Object.entries(content).filter(
      ([name, value]) => comment[name as keyof ReviewCommentContent] !== value,
    ),
  ) as ReviewCommentChange;
}

function Code({ label, code, tone }: { label: string; code: string; tone: string }) {
  return (
    <div>
      <div className="text-text-secondary mb-0.5 text-xs">{label}</div>
      <pre
        dir="ltr"
        className={cn(
          'max-h-72 overflow-auto rounded p-2 font-mono text-xs break-words whitespace-pre-wrap',
          tone,
        )}
      >
        {code}
      </pre>
    </div>
  );
}

/** One comment of a review: what it says, a person's mark on it, and the ways to change it. */
const Comment = memo(function Comment({
  comment,
  file,
  next,
  conversationId,
  readOnly,
}: {
  comment: ReviewComment;
  /** The file it is shown in; none for the whole repository. */
  file?: ReviewFile;
  /** Held outside, as a comment that is moved to another line is mounted anew. */
  next: MutableRefObject<NextFocus | null>;
  conversationId: string;
  readOnly: boolean;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const { showToast } = useToastContext();
  const key = draftKey(comment.reviewId, comment.id);
  const isEditing = useDraft(key) !== undefined && !readOnly;
  const setDraft = useSetAtom(setDraftAtom);
  const { mutate, mutateAsync } = useChangeReviewComment(
    conversationId,
    comment.reviewId,
    comment.id,
    (error) => showToast({ status: 'error', message: failureText(error, localize) }),
  );
  const edit = useRef<HTMLButtonElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  /** The button that takes the place of the one just used gets its focus. */
  useEffect(() => {
    if (next.current?.id !== comment.id) {
      return;
    }
    const button = next.current.button === 'undo' ? undo.current : edit.current;
    if (button) {
      next.current = null;
      button.focus();
    }
  });

  if (comment.removed) {
    return readOnly ? null : (
      <div className="border-border-light bg-surface-primary text-text-secondary flex items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate">
          {localize('com_ui_note_review_removed', { 0: comment.title })}
        </span>
        <Button
          ref={undo}
          size="xs"
          type="button"
          variant="outline"
          aria-label={localize('com_ui_note_review_undo_aria', { 0: comment.title })}
          onClick={() => {
            next.current = { id: comment.id, button: 'edit' };
            mutate({ removed: false });
          }}
        >
          {localize('com_ui_note_review_undo')}
        </Button>
      </div>
    );
  }

  if (isEditing) {
    return (
      <Form
        id={key}
        lines={file && comment.fromLine != null ? file.lines : null}
        onSave={async (content) => {
          const value = changed(comment, content);
          if (Object.keys(value).length > 0) {
            await mutateAsync(value);
          }
        }}
        onClose={() => {
          next.current = { id: comment.id, button: 'edit' };
        }}
      />
    );
  }

  const lines = linesLabel(localize, comment.fromLine, comment.toLine);
  const old = comment.replacement == null ? '' : codeAt(file, comment.fromLine, comment.toLine);

  return (
    <article
      aria-labelledby={headingId}
      data-testid="note-review-comment"
      className="border-border-medium bg-surface-primary text-text-primary space-y-2 rounded-lg border p-3 text-sm"
    >
      <h4 id={headingId} className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">
        <span className={cn('rounded px-2 py-0.5 text-xs', TONES[comment.type])}>
          {localize(TYPE_LABELS[comment.type])}
        </span>
        {!file && comment.path && (
          <span className="text-text-secondary font-mono text-xs break-all">{comment.path}</span>
        )}
        {lines && <span className="text-text-secondary text-xs">{lines}</span>}
        <span className="min-w-0 basis-full break-words">{comment.title}</span>
      </h4>
      <Prose text={comment.why} />
      {comment.replacement != null && (
        <div className="space-y-2">
          {old && (
            <Code
              label={localize('com_ui_note_review_now')}
              code={old}
              tone="bg-status-error-subtle"
            />
          )}
          <Code
            label={localize('com_ui_note_review_suggested')}
            code={comment.replacement}
            tone="bg-status-success-subtle"
          />
        </div>
      )}
      {safeLink(comment.link) && (
        <p className="text-xs">
          <SafeLink href={comment.link}>{comment.linkTitle || comment.link}</SafeLink>
        </p>
      )}
      {!readOnly && (
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label={localize('com_ui_note_review_mark')}
            className="flex flex-wrap gap-1.5"
          >
            {MARKS.map((mark) => {
              const isPressed = comment.mark === mark;
              return (
                <Button
                  key={mark}
                  size="xs"
                  type="button"
                  variant={isPressed ? 'default' : 'outline'}
                  aria-pressed={isPressed}
                  onClick={() => mutate({ mark: isPressed ? null : mark })}
                >
                  {localize(MARK_LABELS[mark])}
                </Button>
              );
            })}
          </div>
          <div className="ms-auto flex gap-1">
            <Button
              ref={edit}
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={localize('com_ui_note_review_edit_aria', { 0: comment.title })}
              onClick={() =>
                setDraft(key, {
                  type: comment.type,
                  title: comment.title,
                  why: comment.why,
                  replacement: comment.replacement ?? '',
                  link: comment.link ?? '',
                  linkTitle: comment.linkTitle ?? '',
                  fromLine: String(comment.fromLine ?? ''),
                  toLine: String(comment.toLine ?? comment.fromLine ?? ''),
                  anchor: comment.toLine ?? 0,
                  focus: true,
                })
              }
            >
              <Pencil className="size-3.5" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={localize('com_ui_note_review_remove_aria', { 0: comment.title })}
              onClick={() => {
                next.current = { id: comment.id, button: 'undo' };
                mutate({ removed: true });
              }}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}
    </article>
  );
});

export default Comment;
