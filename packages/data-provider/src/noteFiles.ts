/**
 * A plot, table or interactive output a note's R cell wrote, as the notes engine addresses it:
 * `<host and prefix>/projects/<note>/runs/<run>/plots|tables|widgets/<file>`. The engine serves
 * these files to OmicsBase only, so a link or image pointing there is broken for every reader;
 * the cell shows its own outputs.
 */
export const ENGINE_RUN_FILE_URL =
  /[^\s()<>[\]"'`]*\/projects\/[^/\s()<>]+\/runs\/[^/\s()<>]+\/(plots|tables|widgets)\/([^/\s()<>?#]+)[^\s()<>[\]"'`]*/;

const RUN_FILE_KINDS = { plots: 'plot', tables: 'table', widgets: 'widget' } as const;

/** The kind and file name of an engine run file, or null for any other URL. */
export function engineRunFile(
  url?: string | null,
): { kind: 'plot' | 'table' | 'widget'; file: string } | null {
  const match = url ? ENGINE_RUN_FILE_URL.exec(url) : null;
  return match
    ? { kind: RUN_FILE_KINDS[match[1] as keyof typeof RUN_FILE_KINDS], file: match[2] }
    : null;
}

/** Extensions a cell's output is shown in rather than only offered for download. */
const INTERACTIVE_PAGE = /\.html?$/i;
const STRUCTURE = /\.(pdb|ent|cif|mmcif)$/i;

/**
 * A page a cell wrote that the note shows as an interactive figure. Plotly, altair and
 * htmlwidgets all save one self-contained page, in R and in Python alike.
 */
export const isInteractivePage = (path: string): boolean => INTERACTIVE_PAGE.test(path);

/** A molecular structure a cell wrote, which the note shows in a viewer. */
export const isStructure = (path: string): boolean => STRUCTURE.test(path);

/** How the viewer reads the structure: PDB, or the CIF family. */
export const structureFormat = (path: string): 'pdb' | 'cif' =>
  /\.(pdb|ent)$/i.test(path) ? 'pdb' : 'cif';

/**
 * What an interactive output may do in the note's frame. It is a page written by code the user
 * ran, so it runs its own scripts and nothing else: no request of any kind leaves it (every
 * fetching directive is `'none'`, so a page that kept a CDN link simply has no library), and
 * the frame carries `sandbox` as well, which gives the page an opaque origin — no cookie, no
 * storage and no reach into the note around it. `data:` and `blob:` cover the images, fonts and
 * workers a self-contained page carries in itself.
 */
export const NOTE_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
  "style-src 'unsafe-inline' data:",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  'worker-src blob:',
  "connect-src 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

/** A byte order mark, then blank space and a doctype: all a page keeps before the policy. */
const LEAD = /^\uFEFF?(\s*<!doctype[^>]*>)?/i;

/** What a figure's frame tells the note when its page starts to leave for another one. */
export const NOTE_FRAME_LEFT = 'omicsbase:figure-left';

/**
 * Runs before any of the page's own code. A page may navigate its own frame (the sandbox allows
 * it and no policy can stop it), and the page it goes to runs without this policy; so the frame
 * tells the note as soon as leaving starts, before the other page answers, let alone finishes
 * loading. It holds on to the note's window before the page can replace `parent`, and its
 * listeners are the first, capturing ones, so no later listener can silence them. A page put
 * in the back/forward cache (`persisted`) is not leaving.
 */
const LEAVE_WATCH =
  `<script>(()=>{const p=parent,s=()=>p.postMessage('${NOTE_FRAME_LEFT}','*');` +
  `addEventListener('beforeunload',s,true);` +
  `addEventListener('pagehide',(e)=>{if(!e.persisted)s()},true)})()</script>`;

/**
 * The page with the frame's policy before anything in it, then the watch on leaving. The policy
 * is the first tag the parser sees, so it opens the document's head itself, and no comment,
 * script or look-alike tag of the page's can come first: the page's own `<html>` and `<head>`
 * then only add to the elements the policy opened. Policies only ever intersect, so a page that
 * carries one of its own cannot widen this.
 */
export function withFramePolicy(html: string): string {
  const [lead, doctype = ''] = LEAD.exec(html) ?? [''];
  return (
    doctype +
    `<meta http-equiv="Content-Security-Policy" content="${NOTE_FRAME_CSP}">` +
    LEAVE_WATCH +
    html.slice(lead.length)
  );
}
