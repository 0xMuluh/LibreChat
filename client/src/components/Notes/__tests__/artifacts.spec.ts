import axios from 'axios';
import { NOTE_FRAME_CSP } from 'librechat-data-provider';
import type { NoteArtifact } from '~/data-provider/Notes/notesCellsApi';
import { loadPages, loadStructures } from '../artifacts';

jest.mock('axios');

const artifact = (over: Partial<NoteArtifact>): NoteArtifact => ({
  id: 'a1',
  executionId: 'e1',
  artifactType: 'file',
  relativePath: 'out.txt',
  mimeType: 'text/plain',
  byteSize: 10,
  contentUrl: '/api/notes/c1/cells/a/executions/b/artifacts/a1/content',
  ...over,
});

const widget = (id: string, over: Partial<NoteArtifact> = {}) =>
  artifact({ id, artifactType: 'widget', relativePath: `runs/c/widgets/${id}.html`, ...over });

type Config = { signal: AbortSignal; onDownloadProgress: (event: { loaded: number }) => void };

/** axios as a browser runs it: progress as the body arrives, then the body, or the abort. */
const respond = (body: string, chunk = body.length) =>
  (axios.get as jest.Mock).mockImplementation(async (_url: string, config: Config) => {
    for (let loaded = chunk; loaded <= body.length; loaded += chunk) {
      config.onDownloadProgress({ loaded });
      if (config.signal.aborted) {
        throw new Error('canceled');
      }
    }
    return { data: body };
  });

describe('loadPages', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reads the engine’s interactive output and the HTML a cell saved itself', async () => {
    respond('<html><head></head></html>');

    const { items, skipped } = await loadPages([
      widget('w1'),
      artifact({ id: 'f1', relativePath: 'figures/umap.html' }),
      artifact({ id: 'f2', relativePath: 'figures/umap.png' }),
    ]);

    expect(items.map((page) => page.name)).toEqual(['w1.html', 'umap.html']);
    expect(items.every((page) => page.html?.includes(NOTE_FRAME_CSP))).toBe(true);
    expect(skipped).toBe(0);
  });

  it('puts the frame’s policy ahead of everything in the page, as the browser parses it', async () => {
    respond('<!--<head>--><script>fetch("https://x.org")</script><head></head>');

    const { items } = await loadPages([widget('w1')]);

    const doc = new DOMParser().parseFromString(items[0].html!, 'text/html');
    const first = doc.head.firstElementChild!;
    expect(first.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(
      first.compareDocumentPosition(
        [...doc.querySelectorAll('script')].find((s) => s.textContent?.includes('x.org'))!,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('shows four figures and counts the rest', async () => {
    respond('<p>fig</p>');

    const { items, skipped } = await loadPages(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => widget(id)),
    );

    expect(items).toHaveLength(4);
    expect(skipped).toBe(2);
    expect(axios.get).toHaveBeenCalledTimes(4);
  });

  it('offers a page too large to show for download, by its stored size or by what arrives', async () => {
    const stored = await loadPages([widget('w1', { byteSize: 9e7 })]);
    expect(stored.items[0].unavailable).toBe('too_large');
    expect(axios.get).not.toHaveBeenCalled();

    // A stored size of 0, or a stale one, is not trusted: the read stops past the cap.
    respond('x'.repeat(30_000_000), 5_000_000);
    const read = await loadPages([widget('w2', { byteSize: 0 })]);
    expect(read.items[0].unavailable).toBe('too_large');
    expect(read.items[0].html).toBeUndefined();
  });

  it('calls a page the app refused as too large just that', async () => {
    (axios.get as jest.Mock).mockRejectedValue(
      Object.assign(new Error('413'), { response: { status: 413 } }),
    );

    const { items } = await loadPages([widget('w1')]);

    expect(items[0].unavailable).toBe('too_large');
  });

  it('marks a page it could not read, and keeps its download', async () => {
    (axios.get as jest.Mock).mockRejectedValue(new Error('410'));

    const { items } = await loadPages([widget('w1')]);

    expect(items[0].unavailable).toBe('failed');
    expect(items[0].downloadUrl).toBeTruthy();
  });
});

describe('loadStructures', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reads PDB and CIF files a cell wrote, in their own format', async () => {
    respond('ATOM      1  N   MET A   1');

    const { items } = await loadStructures([
      artifact({ id: 's1', relativePath: 'fold/ranked_0.pdb' }),
      artifact({ id: 's2', relativePath: 'fold/model.cif' }),
      artifact({ id: 'f1', relativePath: 'fold/scores.csv' }),
    ]);

    expect(items.map((s) => [s.name, s.format])).toEqual([
      ['ranked_0.pdb', 'pdb'],
      ['model.cif', 'cif'],
    ]);
    expect(items[0].data).toContain('ATOM');
  });

  it('counts each structure it does not draw: too large, past the first four, or unreadable', async () => {
    respond('ATOM');
    const many = await loadStructures([
      artifact({ id: 'big', relativePath: 'fold/huge.pdb', byteSize: 9e7 }),
      ...[1, 2, 3, 4, 5].map((i) => artifact({ id: `s${i}`, relativePath: `fold/m${i}.pdb` })),
    ]);
    expect(many.items.map((s) => s.id)).toEqual(['s1', 's2', 's3', 's4']);
    expect(many.skipped).toBe(2);

    (axios.get as jest.Mock).mockRejectedValue(new Error('404'));
    expect(await loadStructures([artifact({ relativePath: 'fold/model.pdb' })])).toEqual({
      items: [],
      skipped: 1,
    });
  });
});
