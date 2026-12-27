import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import Editor, { loader } from '@monaco-editor/react';
import { Spinner, ThemeContext, useRemScale } from '@librechat/client';
import type { editor } from 'monaco-editor';
import type { ReactNode } from 'react';
import type { ReviewCommentType, ReviewFile } from '~/data-provider/Notes/reviewsApi';
import { useLocalize } from '~/hooks';
import { languagesOf } from './text';
import Gap from './Gap';

export interface Lines {
  from: number;
  to: number;
}

/** Monaco's search and go to line open at its first line, which is mostly out of sight here. */
const isSearch = ({ key, ctrlKey, metaKey }: KeyboardEvent) =>
  key === 'F3' || ((ctrlKey || metaKey) && /^[fg]$/i.test(key));

/** Lines of code left above the one a script opens at. */
const LINES_ABOVE = 2;

/** Monaco takes a class name without a slash only, so these are whole roles. */
const TONES: Record<ReviewCommentType, string> = {
  fix: 'bg-status-error-subtle',
  mia: 'bg-status-info-subtle',
  bioc: 'bg-status-info-subtle',
  check: 'bg-status-warning-subtle',
  gap: 'bg-status-neutral-subtle',
};

function themeOf(isDark: boolean, highContrast: boolean): string {
  if (highContrast) {
    return isDark ? 'hc-black' : 'hc-light';
  }
  return isDark ? 'vs-dark' : 'vs';
}

/**
 * One script, read-only, with what belongs under its lines. The editor is as high as its text and
 * the panel scrolls, so that comments scroll, take the focus and are read like the rest of the
 * page. Mount it anew for another file.
 */
export default function Script({
  file,
  start,
  marked,
  boxes,
  onSelect,
}: {
  file: ReviewFile;
  /** The line to open at; the top when null. */
  start: number | null;
  /** The commented lines. */
  marked: Array<Lines & { type: ReviewCommentType }>;
  /** What to show under a line, by its number; 0 is above the first. */
  boxes: Array<{ line: number; content: ReactNode }>;
  /** The selected lines, or null when nothing is selected. */
  onSelect: (lines: Lines | null) => void;
}) {
  const localize = useLocalize();
  const remScale = useRemScale();
  const { resolvedMode, highContrast } = useContext(ThemeContext);
  const [code, setCode] = useState<editor.IStandaloneCodeEditor | null>(null);
  const [isFailed, setFailed] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => {
    let isGone = false;
    loader.init().catch(() => {
      if (!isGone) {
        setFailed(true);
      }
    });
    return () => {
      isGone = true;
    };
  }, []);

  /** Monaco takes every touch on the page's code for itself, and the app's drawer listens too. */
  useEffect(() => {
    const node = scroller.current;
    const stop = (event: TouchEvent) => event.stopPropagation();
    const names = ['touchstart', 'touchmove', 'touchend'] as const;
    names.forEach((name) => node?.addEventListener(name, stop, { passive: true }));
    return () => names.forEach((name) => node?.removeEventListener(name, stop));
  }, []);

  /** The browser searches instead: every line of the code is on the page. */
  useEffect(() => {
    const node = scroller.current;
    const stop = (event: KeyboardEvent) => {
      if (isSearch(event)) {
        event.stopPropagation();
      }
    };
    node?.addEventListener('keydown', stop, true);
    return () => node?.removeEventListener('keydown', stop, true);
  }, []);

  useEffect(() => {
    if (!code) {
      return;
    }
    const lines = code.createDecorationsCollection(
      marked.map(({ from, to, type }) => ({
        range: { startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 1 },
        options: { isWholeLine: true, className: TONES[type], marginClassName: TONES[type] },
      })),
    );
    return () => lines.clear();
  }, [code, marked]);

  /** Once the gaps of the comments are in place and the editor is as high as its text. */
  useEffect(() => {
    if (!code || start == null) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (scroller.current) {
        scroller.current.scrollTop = code.getTopForLineNumber(Math.max(1, start - LINES_ABOVE));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [code, start]);

  const mount = (mounted: editor.IStandaloneCodeEditor) => {
    const fit = () => {
      if (holder.current) {
        holder.current.style.height = `${mounted.getContentHeight()}px`;
        mounted.layout();
      }
    };
    fit();
    // Each comment changes the height, and each fit draws the editor: once a frame is enough.
    let frame = 0;
    mounted.onDidContentSizeChange(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    mounted.onDidChangeCursorSelection(({ selection }) => {
      const { startLineNumber: from, endLineNumber: end, endColumn } = selection;
      const isEmpty = from === end && selection.startColumn === endColumn;
      // A selection that ends before the first character of a line does not take that line.
      const to = endColumn === 1 && end > from ? end - 1 : end;
      select.current(isEmpty ? null : { from, to });
    });
    // The editor itself never scrolls, so the cursor is followed here.
    mounted.onDidChangeCursorPosition(({ source, position }) => {
      const node = scroller.current;
      if (!node || source !== 'keyboard') {
        return;
      }
      const top = mounted.getTopForLineNumber(position.lineNumber);
      const bottom = mounted.getBottomForLineNumber(position.lineNumber);
      if (top < node.scrollTop) {
        node.scrollTop = top;
      } else if (bottom > node.scrollTop + node.clientHeight) {
        node.scrollTop = bottom - node.clientHeight;
      }
    });
    setCode(mounted);
  };

  const options = useMemo<editor.IStandaloneEditorConstructionOptions>(
    () => ({
      readOnly: true,
      domReadOnly: true,
      // Tab goes on to the comments.
      tabFocusMode: true,
      ariaLabel: localize('com_ui_note_review_code', { 0: file.path }),
      minimap: { enabled: false },
      lineNumbers: 'on',
      lineNumbersMinChars: 4,
      lineDecorationsWidth: 8,
      glyphMargin: false,
      folding: false,
      fontSize: Math.round(12 * remScale),
      wordWrap: 'on',
      automaticLayout: true,
      scrollBeyondLastLine: false,
      scrollbar: {
        vertical: 'hidden',
        horizontal: 'hidden',
        handleMouseWheel: false,
        alwaysConsumeMouseWheel: false,
      },
      overviewRulerLanes: 0,
      overviewRulerBorder: false,
      hideCursorInOverviewRuler: true,
      stickyScroll: { enabled: false },
      renderLineHighlight: 'none',
      occurrencesHighlight: 'off',
      selectionHighlight: false,
      renderValidationDecorations: 'off',
      matchBrackets: 'never',
      hover: { enabled: 'off' },
      links: false,
      contextmenu: false,
    }),
    [file.path, localize, remScale],
  );

  return (
    <div
      ref={scroller}
      className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-x-hidden overflow-y-auto"
    >
      <div className="relative">
        {isFailed ? (
          <p role="alert" className="text-text-secondary p-3 text-sm">
            {localize('com_ui_note_review_code_failed')}
          </p>
        ) : (
          <div ref={holder} dir="ltr" className="h-40">
            <Editor
              height="100%"
              value={file.content}
              language={languagesOf(file.path)[0]}
              theme={themeOf(resolvedMode === 'dark', highContrast)}
              loading={<Spinner className="size-5" />}
              onMount={mount}
              options={options}
            />
          </div>
        )}
        {(code || isFailed) &&
          boxes.map(({ line, content }) => (
            <Gap key={line} editor={code} line={line}>
              {content}
            </Gap>
          ))}
      </div>
    </div>
  );
}
