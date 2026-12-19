import { useRef, useState, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { TooltipAnchor } from '@librechat/client';
import { NOTE_FRAME_LEFT } from 'librechat-data-provider';
import { Download, MousePointerClick } from 'lucide-react';
import type { InteractivePage, Shown } from './types';
import { useDownload } from './useDownload';
import { useLocalize } from '~/hooks';

/**
 * What the frame's page may do. It runs its own scripts and saves a file when the reader clicks
 * a figure's own download button; it has no origin of its own, so it reaches neither the note
 * around it nor the reader's session, and it cannot open windows, submit forms or move the
 * note. Its policy (NOTE_FRAME_CSP) stops it fetching anything.
 */
const SANDBOX = 'allow-scripts allow-downloads';
/** How long after the note itself starts to unload a figure's leaving is not its own. */
const UNLOAD_GRACE_MS = 5000;

/**
 * One figure. The page is the frame's own document (`srcdoc`), so there is no address to open
 * it at outside the sandbox. The one thing the sandbox lets a page do is navigate its own frame
 * away, and the policy does not carry over to where it goes; so the figure is taken down as soon
 * as its page says it is leaving (withFramePolicy adds that, ahead of the page's own code), and
 * on any second load in case it did not.
 */
function Figure({ page }: { page: InteractivePage }) {
  const localize = useLocalize();
  const frame = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const unloading = useRef(0);
  const [left, setLeft] = useState(false);

  useEffect(() => {
    // When the reader leaves the app, every frame in it is told to unload too, after the note
    // itself; that is not the figure leaving, and a figure taken down then would stay down on
    // Back. A navigation the reader cancels lifts this after a few seconds.
    const onUnload = () => {
      unloading.current = Date.now();
    };
    // Only this frame's own window: a message from anywhere else changes nothing.
    const onMessage = (event: MessageEvent) => {
      if (
        event.data === NOTE_FRAME_LEFT &&
        event.source &&
        event.source === frame.current?.contentWindow &&
        Date.now() - unloading.current > UNLOAD_GRACE_MS
      ) {
        // Taken down before this handler returns, so the frame is gone before the other page
        // can answer, however busy the note is.
        flushSync(() => setLeft(true));
      }
    };
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('message', onMessage);
    };
  }, []);

  if (left) {
    return (
      <p
        className="text-text-secondary px-1 py-6 text-center text-xs"
        data-testid="note-cell-interactive-left"
      >
        {localize('com_ui_note_interactive_navigated', { 0: page.name })}
      </p>
    );
  }
  if (!page.html) {
    return (
      <p className="text-text-secondary px-1 py-6 text-center text-xs">
        {page.unavailable === 'too_large'
          ? localize('com_ui_note_interactive_too_large', { 0: page.name })
          : localize('com_ui_note_interactive_failed', { 0: page.name })}
      </p>
    );
  }
  return (
    <iframe
      ref={frame}
      srcDoc={page.html}
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      onLoad={() => {
        loads.current += 1;
        if (loads.current > 1) {
          setLeft(true);
        }
      }}
      title={localize('com_ui_note_interactive_frame', { 0: page.name })}
      data-testid="note-cell-interactive-frame"
      className="h-[500px] w-full rounded-lg border-none bg-white"
    />
  );
}

/**
 * The run's interactive figures, each full width under the cell where its plots are. A page
 * that could not be shown keeps its download link, so the result is never silently missing.
 */
export function Interactive({ shown }: { shown: Shown<InteractivePage> }) {
  const localize = useLocalize();
  const { download, pending } = useDownload();

  if (shown.items.length === 0 && shown.skipped === 0) {
    return null;
  }

  return (
    <div className="mb-2.5 space-y-3" data-testid="note-cell-interactive">
      {shown.items.map((page) => (
        <div
          key={page.id}
          className="border-border-light dark:border-border-heavy overflow-hidden rounded-xl border bg-white p-2 shadow-sm dark:bg-black"
        >
          <div className="text-text-secondary mb-1.5 flex items-center justify-between px-1 text-xs">
            <span className="flex items-center gap-1.5 font-medium">
              <MousePointerClick className="text-accent-primary size-3.5" />
              {localize('com_ui_note_interactive_title')}
            </span>
            {page.downloadUrl && (
              <TooltipAnchor
                description={localize('com_ui_note_download_file', { 0: page.name })}
                side="top"
                render={
                  <a
                    href={page.downloadUrl}
                    download={page.name}
                    onClick={(event) =>
                      page.downloadUrl && download(event, page.downloadUrl, page.name)
                    }
                    aria-busy={pending === page.downloadUrl}
                    aria-label={localize('com_ui_note_download_file', { 0: page.name })}
                    className="text-text-secondary hover:bg-surface-hover hover:text-text-primary inline-flex items-center gap-1 rounded p-1 transition-colors"
                  >
                    <Download className="size-3.5" />
                  </a>
                }
              />
            )}
          </div>
          <Figure page={page} />
        </div>
      ))}
      {shown.skipped > 0 && (
        <p className="text-text-secondary px-1 text-xs" data-testid="note-cell-interactive-skipped">
          {localize('com_ui_note_interactive_skipped', { 0: shown.skipped })}
        </p>
      )}
    </div>
  );
}
