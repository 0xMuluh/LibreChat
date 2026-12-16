import { useRef, useState, useEffect } from 'react';
import { createViewer } from '3dmol';
import type { NoteStructure } from './types';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** How the structure is drawn. Cartoon reads a fold, sticks and spheres read the atoms. */
const STYLES = {
  cartoon: { cartoon: { color: 'spectrum' } },
  stick: { stick: { radius: 0.15 } },
  sphere: { sphere: { scale: 0.3 } },
} as const;
type StyleName = keyof typeof STYLES;
const NAMES = [
  ['cartoon', 'com_ui_note_structure_cartoon'],
  ['stick', 'com_ui_note_structure_stick'],
  ['sphere', 'com_ui_note_structure_sphere'],
] as const;

type Viewer = ReturnType<typeof createViewer>;

/**
 * One structure in 3Dmol.js: drag to turn it, scroll to zoom, right-drag to move it. The file is
 * only ever handed to the parser as text; nothing in it reaches the page as markup.
 */
export default function Viewer({ structure }: { structure: NoteStructure }) {
  const localize = useLocalize();
  const host = useRef<HTMLDivElement>(null);
  const viewer = useRef<Viewer | null>(null);
  const [style, setStyle] = useState<StyleName>('cartoon');
  const [spinning, setSpinning] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!host.current) {
      return;
    }
    let current: Viewer | null = null;
    try {
      current = createViewer(host.current, { backgroundColor: 'white' });
      current.addModel(structure.data, structure.format);
      current.setStyle({}, STYLES.cartoon);
      current.zoomTo();
      current.render();
      viewer.current = current;
    } catch {
      setFailed(true);
    }
    return () => {
      current?.clear();
      viewer.current = null;
    };
  }, [structure.data, structure.format]);

  useEffect(() => {
    const shown = viewer.current;
    if (!shown) {
      return;
    }
    shown.setStyle({}, STYLES[style]);
    shown.render();
  }, [style]);

  useEffect(() => {
    viewer.current?.spin(spinning ? 'y' : false);
  }, [spinning]);

  if (failed) {
    return (
      <p className="text-text-secondary px-1 py-6 text-center text-xs">
        {localize('com_ui_note_structure_failed', { 0: structure.name })}
      </p>
    );
  }

  const button =
    'rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-heavy';

  return (
    <>
      <div className="text-text-secondary mb-1.5 flex flex-wrap items-center gap-1 px-1 text-xs">
        {NAMES.map(([name, label]) => (
          <button
            key={name}
            type="button"
            aria-pressed={style === name}
            onClick={() => setStyle(name)}
            className={cn(button, style === name && 'bg-surface-tertiary text-text-primary')}
          >
            {localize(label)}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={spinning}
          onClick={() => setSpinning((on) => !on)}
          className={cn(button, spinning && 'bg-surface-tertiary text-text-primary')}
        >
          {localize('com_ui_note_structure_spin')}
        </button>
        <button
          type="button"
          onClick={() => {
            viewer.current?.zoomTo();
            viewer.current?.render();
          }}
          className={button}
        >
          {localize('com_ui_note_structure_reset')}
        </button>
      </div>
      <div
        ref={host}
        data-testid="note-cell-structure-canvas"
        className="relative h-[500px] w-full overflow-hidden rounded-lg bg-white"
      />
    </>
  );
}
