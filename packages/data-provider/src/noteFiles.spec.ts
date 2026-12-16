import {
  isStructure,
  engineRunFile,
  NOTE_FRAME_CSP,
  NOTE_FRAME_LEFT,
  withFramePolicy,
  structureFormat,
  isInteractivePage,
} from './noteFiles';

const engineUrl = (kind: string, file: string) =>
  `http://engine:8001/projects/note-1/runs/cell_ab/${kind}/${file}`;

describe('engineRunFile', () => {
  it('names a run’s plots, tables and interactive outputs', () => {
    expect(engineRunFile(engineUrl('plots', 'plot_001.png'))).toEqual({
      kind: 'plot',
      file: 'plot_001.png',
    });
    expect(engineRunFile(engineUrl('tables', 'table_001.csv'))).toEqual({
      kind: 'table',
      file: 'table_001.csv',
    });
    expect(engineRunFile(engineUrl('widgets', 'widget_001.html'))).toEqual({
      kind: 'widget',
      file: 'widget_001.html',
    });
  });

  it('leaves every other URL alone', () => {
    expect(engineRunFile('https://example.org/widgets/widget_001.html')).toBeNull();
    expect(engineRunFile(null)).toBeNull();
  });
});

describe('what a cell’s own files are shown as', () => {
  it('shows a page as an interactive figure', () => {
    expect(isInteractivePage('figures/volcano.html')).toBe(true);
    expect(isInteractivePage('figures/volcano.HTM')).toBe(true);
    expect(isInteractivePage('figures/volcano.png')).toBe(false);
    expect(isInteractivePage('html')).toBe(false);
  });

  it('shows PDB and the CIF family in the viewer, and reads each in its own format', () => {
    expect(isStructure('fold/ranked_0.pdb')).toBe(true);
    expect(isStructure('fold/model.cif')).toBe(true);
    expect(isStructure('fold/model.mmcif')).toBe(true);
    expect(isStructure('fold/model.pdb.gz')).toBe(false);
    expect(isStructure('notes.txt')).toBe(false);
    expect(structureFormat('fold/ranked_0.pdb')).toBe('pdb');
    expect(structureFormat('fold/model.ent')).toBe('pdb');
    expect(structureFormat('fold/model.mmcif')).toBe('cif');
  });
});

describe('withFramePolicy', () => {
  it('reaches nothing: no network, no other origin, no plugin', () => {
    expect(NOTE_FRAME_CSP).toContain("default-src 'none'");
    expect(NOTE_FRAME_CSP).toContain("connect-src 'none'");
    expect(NOTE_FRAME_CSP).toContain("frame-src 'none'");
    expect(NOTE_FRAME_CSP).toContain("base-uri 'none'");
    expect(NOTE_FRAME_CSP).not.toMatch(/https?:/);
  });

  const policy = `<meta http-equiv="Content-Security-Policy" content="${NOTE_FRAME_CSP}">`;
  const watch =
    `<script>(()=>{const p=parent,s=()=>p.postMessage('${NOTE_FRAME_LEFT}','*');` +
    `addEventListener('beforeunload',s,true);` +
    `addEventListener('pagehide',(e)=>{if(!e.persisted)s()},true)})()</script>`;
  const meta = policy + watch;

  it('puts the policy right after the doctype, before anything the page loads', () => {
    const page =
      '<!DOCTYPE html><html><head><script src="plotly.js"></script></head><body></body></html>';
    expect(withFramePolicy(page)).toBe(`<!DOCTYPE html>${meta}${page.slice(15)}`);
  });

  it('puts the policy first in a page without a doctype or head', () => {
    expect(withFramePolicy('<div id="widget"></div>')).toBe(`${meta}<div id="widget"></div>`);
  });

  it.each([
    ['a head inside a comment', '<!--<head>--><script>fetch("https://x.org")</script>'],
    ['a script before the head', '<script>fetch("https://x.org")</script><head></head>'],
    [
      'a tag that only starts like head',
      '<head-x></head-x><script>fetch("https://x.org")</script>',
    ],
    ['a comment before the doctype', '<!-- x --><!DOCTYPE html><script>fetch(1)</script>'],
  ])('cannot be put after the page’s own code by %s', (_, page) => {
    expect(withFramePolicy(page)).toBe(meta + page);
  });

  it('drops a byte order mark and keeps blank space and the doctype ahead of the policy', () => {
    expect(withFramePolicy('\uFEFF\n  <!doctype html>\n<script>1</script>')).toBe(
      `\n  <!doctype html>${meta}\n<script>1</script>`,
    );
    expect(withFramePolicy('\uFEFF<script>1</script>')).toBe(`${meta}<script>1</script>`);
  });

  it('cannot be widened by a policy the page carries itself', () => {
    const page =
      '<html><head></head><body><meta http-equiv="Content-Security-Policy" content="default-src *"></body></html>';
    const framed = withFramePolicy(page);
    expect(framed.indexOf(NOTE_FRAME_CSP)).toBeLessThan(framed.indexOf('default-src *'));
  });
});
