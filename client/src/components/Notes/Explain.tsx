import { useState } from 'react';
import { TooltipAnchor } from '@librechat/client';
import { Loader2, TriangleAlert } from 'lucide-react';
import type {
  NoteExplainErrorCode,
  NoteCellExecution,
  NoteExplanation,
  NoteExplainRow,
} from '~/data-provider/Notes/notesCellsApi';
import type { TranslationKeys } from '~/hooks';
import { noteCellsApi } from '~/data-provider/Notes/notesCellsApi';
import { useLocalize } from '~/hooks';

const MODEL_NAMES: Record<string, string> = { 'claude-sonnet-5-5': 'Claude Sonnet 5.5' };

const ERROR_KEYS: Record<NoteExplainErrorCode, TranslationKeys> = {
  not_explainable: 'com_ui_note_explain_none',
  no_balance: 'com_ui_note_explain_no_balance',
  unavailable: 'com_ui_note_explain_failed',
};

const linkClass =
  'rounded underline decoration-dotted underline-offset-2 hover:text-text-primary focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-heavy';

function errorCode(err: unknown): NoteExplainErrorCode {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return code === 'not_explainable' || code === 'no_balance' ? code : 'unavailable';
}

/** Explain state for the shown run; kept per run, so another run in the history starts closed. */
export function useExplain(
  conversationId: string | null | undefined,
  execution: NoteCellExecution | null | undefined,
  canExplain: boolean,
) {
  const id = execution?.id ?? null;
  const [fetched, setFetched] = useState<{ id: string; explanation: NoteExplanation } | null>(
    null,
  );
  const [openId, setOpenId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; code: NoteExplainErrorCode } | null>(null);

  const explanation =
    (fetched && fetched.id === id ? fetched.explanation : null) ?? execution?.explanation ?? null;
  const open = id != null && openId === id;
  const pending = id != null && pendingId === id;
  const error = failure && failure.id === id ? failure.code : null;
  const available =
    execution?.status === 'completed' &&
    !!execution.bookRefs &&
    (explanation != null || (canExplain && !!conversationId));

  async function toggle() {
    if (!id || !execution || pending) {
      return;
    }
    if (explanation) {
      setOpenId(open ? null : id);
      return;
    }
    if (!canExplain || !conversationId) {
      return;
    }
    setPendingId(id);
    setFailure(null);
    try {
      const result = await noteCellsApi.explainExecution(conversationId, execution.cellId, id);
      setFetched({ id, explanation: result });
      setOpenId(id);
    } catch (err) {
      setFailure({ id, code: errorCode(err) });
    } finally {
      setPendingId(null);
    }
  }

  return { available, explanation, open, pending, error, toggle };
}

type ExplainState = ReturnType<typeof useExplain>;

/** The Explain action in the book line's row. */
export function ExplainButton({ state, panelId }: { state: ExplainState; panelId: string }) {
  const localize = useLocalize();
  return (
    <>
      <span aria-hidden="true">·</span>
      <TooltipAnchor
        description={localize('com_ui_note_explain_tooltip')}
        side="top"
        render={
          <button
            type="button"
            onClick={state.toggle}
            disabled={state.pending}
            aria-expanded={state.explanation ? state.open : undefined}
            aria-controls={state.explanation ? panelId : undefined}
            className={`inline-flex items-center gap-1 ${linkClass}`}
            data-testid="note-cell-explain"
          >
            {state.pending && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
            {localize(state.pending ? 'com_ui_note_explaining' : 'com_ui_note_explain')}
          </button>
        }
      />
    </>
  );
}

function lines(row: NoteExplainRow, localize: ReturnType<typeof useLocalize>): string {
  return row.firstLine === row.lastLine
    ? localize('com_ui_note_explain_line', { 0: row.firstLine })
    : localize('com_ui_note_explain_lines', { 0: row.firstLine, 1: row.lastLine });
}

/** The table of decisions under the book line, or why there is none. */
export function ExplainPanel({ state, id }: { state: ExplainState; id: string }) {
  const localize = useLocalize();
  const { explanation, open, error } = state;

  if (error) {
    return (
      <div role="alert" className="text-status-error text-2xs mt-1">
        {localize(ERROR_KEYS[error])}
      </div>
    );
  }
  if (!explanation || !open) {
    return null;
  }
  const model = MODEL_NAMES[explanation.model] ?? explanation.model;
  const header = 'text-text-secondary py-1 pr-3 text-left font-medium';
  const cell = 'py-1 pr-3 align-top';

  return (
    <div
      id={id}
      className="text-text-secondary text-2xs mt-1.5"
      data-testid="note-cell-explanation"
    >
      {explanation.rows.length === 0 ? (
        <p>{localize('com_ui_note_explain_empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-border-light dark:border-border-heavy border-b">
                <th scope="col" className={header}>
                  {localize('com_ui_note_explain_decision')}
                </th>
                <th scope="col" className={header}>
                  {localize('com_ui_note_explain_code')}
                </th>
                <th scope="col" className={header}>
                  {localize('com_ui_note_explain_books')}
                </th>
                <th scope="col" className={header}>
                  {localize('com_ui_note_explain_check')}
                </th>
              </tr>
            </thead>
            <tbody>
              {explanation.rows.map((row, i) => (
                <tr
                  key={`${row.firstLine}-${i}`}
                  className="border-border-light dark:border-border-heavy border-b last:border-b-0"
                >
                  <td className={`${cell} text-text-primary`}>
                    {row.source === 'flag' && (
                      <TriangleAlert
                        className="text-status-warning mr-1 inline size-3 align-text-bottom"
                        aria-label={localize('com_ui_note_explain_flag')}
                      />
                    )}
                    {row.decision}
                  </td>
                  <td className={`${cell} whitespace-nowrap`}>
                    {lines(row, localize)}
                    <span className="block font-mono">
                      {row.functions.map((fn) => `${fn}()`).join(', ')}
                    </span>
                  </td>
                  <td className={cell}>
                    {row.books.length === 0
                      ? '—'
                      : row.books.map((book) => (
                          <a
                            key={book.url}
                            href={book.url}
                            target="_blank"
                            rel="noreferrer"
                            className={`block ${linkClass}`}
                            aria-label={localize('com_ui_note_book_link_aria', { 0: book.label })}
                          >
                            {book.label}
                          </a>
                        ))}
                  </td>
                  <td className={cell}>{row.check || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-text-tertiary mt-1">
        {localize('com_ui_note_explain_footer', { 0: model })}
        {explanation.dropped > 0 &&
          ` ${localize('com_ui_note_explain_dropped', { 0: explanation.dropped })}`}
      </p>
    </div>
  );
}
