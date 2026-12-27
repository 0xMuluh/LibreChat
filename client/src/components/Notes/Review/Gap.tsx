import { useLayoutEffect, useRef } from 'react';
import type { editor } from 'monaco-editor';
import type { ReactNode } from 'react';

/**
 * Content under a line of the code, or above the first one for line 0. Monaco keeps an empty
 * view zone as high as the content, which lies over it: in a zone itself buttons and fields would
 * get no clicks. Without an editor the content follows the text around it.
 */
export default function Gap({
  editor,
  line,
  children,
}: {
  editor: editor.IStandaloneCodeEditor | null;
  line: number;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !editor) {
      return;
    }
    const zone = {
      afterLineNumber: line,
      heightInPx: node.offsetHeight,
      domNode: document.createElement('div'),
    };
    let id = '';
    const place = () => {
      node.style.top = `${line > 0 ? editor.getBottomForLineNumber(line) : 0}px`;
    };
    editor.changeViewZones((zones) => {
      id = zones.addZone(zone);
    });
    place();
    const observer = new ResizeObserver(() => {
      if (node.offsetHeight === zone.heightInPx) {
        return;
      }
      zone.heightInPx = node.offsetHeight;
      editor.changeViewZones((zones) => zones.layoutZone(id));
      place();
    });
    observer.observe(node);
    // The gaps above and the wrapping of long lines move this one.
    const moves = [editor.onDidContentSizeChange(place), editor.onDidLayoutChange(place)];
    return () => {
      observer.disconnect();
      moves.forEach((move) => move.dispose());
      editor.changeViewZones((zones) => zones.removeZone(id));
    };
  }, [editor, line]);

  return (
    <div
      ref={box}
      data-line={line}
      className={
        editor
          ? 'absolute start-3 end-3 space-y-2 py-2 @md/exhibit:start-12'
          : 'space-y-2 px-3 py-2'
      }
    >
      {children}
    </div>
  );
}
