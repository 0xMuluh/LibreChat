import { Download, MousePointerClick } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import type { InteractivePage } from './types';
import { useDownload } from './useDownload';
import { useLocalize } from '~/hooks';

/** What the frame's page is allowed to do. It runs its own scripts and saves what the reader
 * asks for; it has no origin of its own, so it reaches neither the note around it nor the
 * reader's session. Its policy (NOTE_FRAME_CSP) stops it reaching the network. */
const SANDBOX = 'allow-scripts allow-downloads';

/**
 * The run's interactive figures, each full width under the cell where its plots are. A page
 * that could not be read keeps its download link, so the result is never silently missing.
 */
export function Interactive({ pages }: { pages: InteractivePage[] }) {
  const localize = useLocalize();
  const { download, pending } = useDownload();

  if (pages.length === 0) {
    return null;
  }

  return (
    <div className="mb-2.5 space-y-3" data-testid="note-cell-interactive">
      {pages.map((page) => (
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
          {page.url ? (
            <iframe
              src={page.url}
              sandbox={SANDBOX}
              referrerPolicy="no-referrer"
              title={localize('com_ui_note_interactive_frame', { 0: page.name })}
              data-testid="note-cell-interactive-frame"
              className="h-[500px] w-full rounded-lg border-none bg-white"
            />
          ) : (
            <p className="text-text-secondary px-1 py-6 text-center text-xs">
              {page.unavailable === 'too_large'
                ? localize('com_ui_note_interactive_too_large', { 0: page.name })
                : localize('com_ui_note_interactive_failed', { 0: page.name })}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
