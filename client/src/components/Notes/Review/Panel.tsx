import { useEffect, useMemo, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import copy from 'copy-to-clipboard';
import { MessageSquarePlus } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { Button, Spinner, fieldControl, useToastContext } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ReviewComment, ReviewData, ReviewFile } from '~/data-provider/Notes/reviewsApi';
import type { Draft, NextFocus, OpenReview } from './state';
import type { Lines } from './Script';
import {
  fileUrl,
  progress,
  commitUrl,
  commentsAt,
  linesLabel,
  shortCommit,
  reviewMarkdown,
} from './text';
import { useAddReviewComment, useNoteReview } from '~/data-provider/Notes/reviewsApi';
import { newDraftKey, setDraftAtom, useDraft } from './state';
import Shell from '~/components/Exhibit/Shell';
import { useShareContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import Comment from './Comment';
import Script from './Script';
import { cn } from '~/utils';
import Form from './Form';

const COPIED_MS = 3000;
const linkClass = 'underline decoration-dotted underline-offset-2 hover:text-text-primary';

const emptyDraft: Draft = {
  type: 'check',
  title: '',
  why: '',
  replacement: '',
  link: '',
  linkTitle: '',
  fromLine: '',
  toLine: '',
  anchor: 0,
};

/** Where a review opens: the first script with comments, or else what there is. */
function firstPlace({ review, comments }: ReviewData): string | null {
  const kept = comments.filter(({ removed }) => !removed);
  const commented = review.files.find(({ path }) => kept.some((one) => one.path === path));
  return kept.length > 0 && !commented ? null : ((commented ?? review.files[0])?.path ?? null);
}

function CopyReview({ data }: { data: ReviewData }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [isCopied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <CopyButton
      isCopied={isCopied}
      label={localize('com_ui_note_review_copy')}
      onClick={() => {
        const text = reviewMarkdown(data.review, data.comments, localize);
        if (!copy(text, { format: 'text/plain' })) {
          showToast({ status: 'error', message: localize('com_ui_copy_failed') });
          return;
        }
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), COPIED_MS);
      }}
    />
  );
}

/** One file with its comments, or, without a file, the comments on the whole repository. */
function Place({
  data,
  file,
  readOnly,
  conversationId,
}: {
  data: ReviewData;
  file?: ReviewFile;
  readOnly: boolean;
  conversationId: string;
}) {
  const localize = useLocalize();
  const { review, comments } = data;
  const place = file?.path ?? null;
  const [selected, setSelected] = useState<Lines | null>(null);
  const key = newDraftKey(review.id, place);
  const stored = useDraft(key);
  const draft = readOnly ? undefined : stored;
  const setDraft = useSetAtom(setDraftAtom);
  /** The selection a new comment is for. One already begun keeps its lines. */
  const lines = file && !draft?.touched ? selected : null;
  const { mutateAsync } = useAddReviewComment(conversationId, review.id);
  const add = useRef<HTMLButtonElement>(null);
  const next = useRef<NextFocus | null>(null);

  const here = useMemo(
    () => commentsAt(comments, review.files, place),
    [comments, review.files, place],
  );
  const shown = readOnly ? here.filter(({ removed }) => !removed) : here;
  const marked = useMemo(
    () =>
      here.flatMap(({ removed, fromLine: from, toLine, type }) =>
        removed || from == null ? [] : [{ from, to: toLine ?? from, type }],
      ),
    [here],
  );

  /** A form that was just asked for takes the focus, and with it the view. */
  const [start] = useState(() =>
    draft?.focus || marked.length === 0 ? null : Math.min(...marked.map(({ from }) => from)),
  );

  const card = (comment: ReviewComment) => (
    <Comment
      key={comment.id}
      file={file}
      next={next}
      comment={comment}
      readOnly={readOnly}
      conversationId={conversationId}
    />
  );
  const form = draft && (
    <Form
      key="new"
      id={key}
      lines={file ? file.lines : null}
      onSave={(content) => mutateAsync({ ...content, path: place })}
      onClose={() => add.current?.focus()}
    />
  );

  const boxes = new Map<number, ReactNode[]>();
  const put = (line: number, content: ReactNode) =>
    boxes.set(line, [...(boxes.get(line) ?? []), content]);
  shown.forEach((comment) => put(comment.toLine ?? comment.fromLine ?? 0, card(comment)));
  if (draft) {
    put(draft.anchor, form);
  }

  return (
    <section
      aria-label={place ?? localize('com_ui_note_review_whole')}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="border-border-light flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs">
        <h3 className="min-w-0 break-all">
          {file ? (
            <a
              href={fileUrl(review, file.path)}
              target="_blank"
              rel="noopener noreferrer"
              className={cn('font-mono', linkClass)}
            >
              {file.path}
            </a>
          ) : (
            localize('com_ui_note_review_whole')
          )}
        </h3>
        {!readOnly && (
          <Button
            ref={add}
            size="xs"
            type="button"
            variant="outline"
            onClick={() =>
              setDraft(key, {
                ...(draft ?? emptyDraft),
                ...(lines && {
                  fromLine: String(lines.from),
                  toLine: String(lines.to),
                  anchor: lines.to,
                }),
                focus: true,
              })
            }
          >
            <MessageSquarePlus className="size-3.5" aria-hidden="true" />
            {lines
              ? localize('com_ui_note_review_add_at', {
                  0: linesLabel(localize, lines.from, lines.to),
                })
              : localize('com_ui_note_review_add')}
          </Button>
        )}
      </div>
      {file ? (
        <Script
          file={file}
          start={start}
          marked={marked}
          onSelect={setSelected}
          boxes={[...boxes].sort(([a], [b]) => a - b).map(([line, content]) => ({ line, content }))}
        />
      ) : (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {form}
          {shown.map(card)}
          {shown.length === 0 && !draft && (
            <p className="text-text-secondary text-sm">{localize('com_ui_note_review_none')}</p>
          )}
          {review.skipped.length > 0 && (
            <details className="text-text-secondary text-xs">
              <summary className="cursor-pointer">
                {localize('com_ui_note_review_left_out', { 0: review.skipped.length })}
              </summary>
              <ul className="mt-1 space-y-0.5">
                {review.skipped.map(({ path, reason }) => (
                  <li key={path} className="break-words">
                    <span className="font-mono">{path}</span> {reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}

function Loaded({
  data,
  readOnly,
  conversationId,
}: {
  data: ReviewData;
  readOnly: boolean;
  conversationId: string;
}) {
  const localize = useLocalize();
  const { review, comments } = data;
  /** Chosen once, so that comments still being added do not move the reader to another file. */
  const [place, setPlace] = useState(() => firstPlace(data));
  const file = review.files.find(({ path }) => path === place);
  const { total, marked } = progress(comments);
  const places = [
    ...review.files.map(({ path }) => ({ path, label: path })),
    { path: null, label: localize('com_ui_note_review_whole') },
  ].map((one) => ({
    ...one,
    count: progress(commentsAt(comments, review.files, one.path)).total,
  }));

  return (
    <>
      <div className="border-border-light text-text-secondary flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-3 py-1.5 text-xs">
        <a href={commitUrl(review)} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {localize('com_ui_note_review_commit')}{' '}
          <span className="font-mono">{shortCommit(review.commit)}</span>
        </a>
        <span role="status">
          {readOnly
            ? localize('com_ui_note_review_count', { count: total })
            : localize('com_ui_note_review_progress', { 0: marked, 1: total })}
        </span>
      </div>
      <div className="border-border-light shrink-0 border-b p-2 @md/exhibit:hidden">
        <select
          aria-label={localize('com_ui_note_review_files')}
          value={file?.path ?? ''}
          onChange={(event) => setPlace(event.target.value || null)}
          className={fieldControl}
        >
          {places.map(({ path, label, count }) => (
            <option key={label} value={path ?? ''}>
              {count > 0 ? `${label} (${count})` : label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex min-h-0 flex-1">
        <nav
          aria-label={localize('com_ui_note_review_files')}
          className="border-border-light hidden w-44 shrink-0 overflow-y-auto border-e p-2 @md/exhibit:block"
        >
          <ul className="space-y-0.5">
            {places.map(({ path, label, count }) => {
              const isShown = path === (file?.path ?? null);
              return (
                <li key={label}>
                  <button
                    type="button"
                    title={label}
                    aria-current={isShown || undefined}
                    onClick={() => setPlace(path)}
                    className={cn(
                      'hover:bg-surface-hover focus-visible:ring-ring-primary flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start text-xs focus-visible:ring-2 focus-visible:outline-hidden',
                      isShown && 'bg-surface-active font-medium',
                    )}
                  >
                    <span className="min-w-0 break-all">{label}</span>
                    {count > 0 && (
                      <span className="text-text-secondary shrink-0">
                        <span aria-hidden="true">{count}</span>
                        <span className="sr-only">
                          {localize('com_ui_note_review_count', { count })}
                        </span>
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
        <Place
          key={file?.path ?? ''}
          data={data}
          file={file}
          readOnly={readOnly}
          conversationId={conversationId}
        />
      </div>
    </>
  );
}

/** A code review beside its note: the scripts with the comments on their lines. */
export default function Panel({
  conversationId,
  reviewId,
  live = false,
  onClose,
}: OpenReview & {
  /** The agent may still be adding comments. */
  live?: boolean;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { isSharedConvo = false } = useShareContext();
  const { data, isError, isFetching, refetch } = useNoteReview(conversationId, reviewId, live);
  return (
    <Shell
      title={data?.review.repository ?? localize('com_ui_note_review')}
      closeLabel={localize('com_ui_note_review_close')}
      onClose={onClose}
      actions={data && <CopyReview data={data} />}
    >
      {data ? (
        <Loaded data={data} readOnly={isSharedConvo} conversationId={conversationId} />
      ) : (
        <div className="text-text-secondary flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm">
          {isError && !isFetching ? (
            <>
              <p role="alert">{localize('com_ui_note_review_load_failed')}</p>
              <Button type="button" variant="outline" onClick={() => void refetch()}>
                {localize('com_ui_retry')}
              </Button>
            </>
          ) : (
            <span role="status">
              <Spinner className="size-5" aria-hidden="true" />
              <span className="sr-only">{localize('com_ui_loading')}</span>
            </span>
          )}
        </div>
      )}
    </Shell>
  );
}
