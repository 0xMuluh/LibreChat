import { Fragment, useState } from 'react';
import { TooltipAnchor } from '@librechat/client';
import type { ReactNode } from 'react';
import type { NoteCellExecution } from '~/data-provider/Notes/notesCellsApi';
import { useLocalize } from '~/hooks';

const linkClass =
  'rounded underline decoration-dotted underline-offset-2 hover:text-text-primary focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-heavy';

/**
 * Inline code, or a markdown link; a link the agent wrapped in parentheses loses them. Some models
 * write the link as an HTML anchor instead, which is read the same way.
 */
const INLINE =
  /`([^`]+)`|\(\[([^\]]+)\]\(([^)\s]+)\)\)|\[([^\]]+)\]\(([^)\s]+)\)|<a\s[^>]*?href=["']([^"']+)["'][^>]*>([^<]*)<\/a>/gi;

type Part = string | { code: string } | { label: string; url: string };

/** One paragraph of the agent's text as plain text, code and links. */
export function inlineParts(text: string): Part[] {
  const source = text.replace(/\*\*/g, '');
  const parts: Part[] = [];
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) {
      parts.push(source.slice(last, index));
    }
    const label = match[2] ?? match[4] ?? match[7];
    const url = match[3] ?? match[5] ?? match[6];
    if (match[1] != null) {
      parts.push({ code: match[1] });
    } else if (/^https?:\/\//.test(url)) {
      parts.push({ label, url });
    } else {
      parts.push(label);
    }
    last = index + match[0].length;
  }
  const rest = source.slice(last);
  if (rest) {
    parts.push(rest);
  }
  return parts;
}

/** Explain for the shown run: open or closed, kept per run. */
export function useExplain(execution: NoteCellExecution | null | undefined) {
  const id = execution?.id ?? null;
  const [openId, setOpenId] = useState<string | null>(null);
  const choices = execution?.status === 'completed' ? execution.choices?.trim() || null : null;
  const open = choices != null && openId === id;
  const toggle = () => setOpenId(open ? null : id);
  return { choices, open, toggle };
}

type ExplainState = ReturnType<typeof useExplain>;

/** The Explain action in the book line's row. */
export function ExplainButton({ state, panelId }: { state: ExplainState; panelId: string }) {
  const localize = useLocalize();
  return (
    <TooltipAnchor
      description={localize('com_ui_note_explain_tooltip')}
      side="top"
      render={
        <button
          type="button"
          onClick={state.toggle}
          aria-expanded={state.open}
          aria-controls={panelId}
          className={linkClass}
          data-testid="note-cell-explain"
        >
          {localize('com_ui_note_explain')}
        </button>
      }
    />
  );
}

/** The agent's account of the cell's analysis choices, each book link shown as a citation. */
export function ExplainPanel({ state, id }: { state: ExplainState; id: string }) {
  const localize = useLocalize();
  if (!state.choices || !state.open) {
    return null;
  }
  const numbers = new Map<string, number>();
  const cite = (label: string, url: string, key: number): ReactNode => {
    if (!numbers.has(url)) {
      numbers.set(url, numbers.size + 1);
    }
    return (
      <TooltipAnchor
        key={key}
        description={label}
        side="top"
        render={
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className={linkClass}
            aria-label={localize('com_ui_note_book_link_aria', { 0: label })}
          >
            [{numbers.get(url)}]
          </a>
        }
      />
    );
  };

  return (
    <div
      id={id}
      className="text-text-secondary mt-1.5 space-y-1.5 text-xs leading-5"
      data-testid="note-cell-explanation"
    >
      {state.choices.split(/\n\s*\n/).map((paragraph, i) => (
        <p key={i}>
          {inlineParts(paragraph.trim()).map((part, j) => {
            if (typeof part === 'string') {
              return <Fragment key={j}>{part}</Fragment>;
            }
            if ('code' in part) {
              return (
                <code key={j} className="font-mono">
                  {part.code}
                </code>
              );
            }
            return cite(part.label, part.url, j);
          })}
        </p>
      ))}
    </div>
  );
}
