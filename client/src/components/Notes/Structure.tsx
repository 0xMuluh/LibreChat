import { lazy, Suspense } from 'react';
import { Download, Atom } from 'lucide-react';
import { Spinner, TooltipAnchor } from '@librechat/client';
import type { NoteStructure, Shown } from './types';
import { useDownload } from './useDownload';
import { useLocalize } from '~/hooks';

/** The viewer carries WebGL and a structure parser; it loads when a cell has a structure. */
const Viewer = lazy(() => import('./Viewer'));

/** Each structure a run wrote, full width under the cell, in a viewer the reader can turn. */
export function Structures({ shown }: { shown: Shown<NoteStructure> }) {
  const localize = useLocalize();
  const { download, pending } = useDownload();

  if (shown.items.length === 0 && shown.skipped === 0) {
    return null;
  }

  return (
    <div className="mb-2.5 space-y-3" data-testid="note-cell-structures">
      {shown.items.map((structure) => (
        <div
          key={structure.id}
          className="border-border-light dark:border-border-heavy overflow-hidden rounded-xl border bg-white p-2 shadow-sm dark:bg-black"
        >
          <div className="text-text-secondary mb-1.5 flex items-center justify-between px-1 text-xs">
            <span className="flex items-center gap-1.5 font-medium">
              <Atom className="text-accent-primary size-3.5" />
              {localize('com_ui_note_structure_title', { 0: structure.name })}
            </span>
            {structure.downloadUrl && (
              <TooltipAnchor
                description={localize('com_ui_note_download_file', { 0: structure.name })}
                side="top"
                render={
                  <a
                    href={structure.downloadUrl}
                    download={structure.name}
                    onClick={(event) =>
                      structure.downloadUrl &&
                      download(event, structure.downloadUrl, structure.name)
                    }
                    aria-busy={pending === structure.downloadUrl}
                    aria-label={localize('com_ui_note_download_file', { 0: structure.name })}
                    className="text-text-secondary hover:bg-surface-hover hover:text-text-primary inline-flex items-center gap-1 rounded p-1 transition-colors"
                  >
                    <Download className="size-3.5" />
                  </a>
                }
              />
            )}
          </div>
          <Suspense
            fallback={
              <div className="flex h-[500px] w-full items-center justify-center rounded-lg bg-white">
                <Spinner className="size-5" />
              </div>
            }
          >
            <Viewer structure={structure} />
          </Suspense>
        </div>
      ))}
      {shown.skipped > 0 && (
        <p className="text-text-secondary px-1 text-xs" data-testid="note-cell-structures-skipped">
          {localize('com_ui_note_structure_skipped', { 0: shown.skipped })}
        </p>
      )}
    </div>
  );
}
