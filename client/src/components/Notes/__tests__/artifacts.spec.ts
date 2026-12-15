import axios from 'axios';
import { NOTE_FRAME_CSP } from 'librechat-data-provider';
import type { NoteArtifact } from '~/data-provider/Notes/notesCellsApi';
import { loadPages, loadStructures } from '../artifacts';

jest.mock('axios');

/** jsdom's Blob has no text(); FileReader reads it. */
const read = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });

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

describe('loadPages', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.URL.createObjectURL = jest.fn(() => 'blob:page');
  });

  it('reads the engine’s interactive output and the HTML a cell saved itself', async () => {
    (axios.get as jest.Mock).mockResolvedValue({ data: '<html><head></head></html>' });

    const pages = await loadPages([
      artifact({
        id: 'w1',
        artifactType: 'widget',
        relativePath: 'runs/c/widgets/widget_001.html',
      }),
      artifact({ id: 'f1', relativePath: 'figures/umap.html' }),
      artifact({ id: 'f2', relativePath: 'figures/umap.png' }),
    ]);

    expect(pages.map((page) => page.name)).toEqual(['widget_001.html', 'umap.html']);
    expect(pages.every((page) => page.url === 'blob:page')).toBe(true);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('puts the frame’s policy into the page before the frame loads it', async () => {
    (axios.get as jest.Mock).mockResolvedValue({
      data: '<html><head><script src="https://cdn.example.org/plotly.js"></script></head></html>',
    });

    await loadPages([artifact({ artifactType: 'widget', relativePath: 'runs/c/widgets/w.html' })]);

    const blob = (global.URL.createObjectURL as jest.Mock).mock.calls[0][0] as Blob;
    const html = await read(blob);
    expect(blob.type).toBe('text/html');
    expect(html).toContain(NOTE_FRAME_CSP);
    expect(html.indexOf(NOTE_FRAME_CSP)).toBeLessThan(html.indexOf('cdn.example.org'));
  });

  it('offers a page too large to show for download instead of reading it', async () => {
    const pages = await loadPages([
      artifact({ artifactType: 'widget', relativePath: 'runs/c/widgets/w.html', byteSize: 9e7 }),
    ]);

    expect(pages[0].unavailable).toBe('too_large');
    expect(pages[0].url).toBeUndefined();
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('marks a page it could not read, and keeps its download', async () => {
    (axios.get as jest.Mock).mockRejectedValue(new Error('410'));

    const pages = await loadPages([
      artifact({ artifactType: 'widget', relativePath: 'runs/c/widgets/w.html' }),
    ]);

    expect(pages[0].unavailable).toBe('failed');
    expect(pages[0].downloadUrl).toBeTruthy();
  });
});

describe('loadStructures', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reads PDB and CIF files a cell wrote, in their own format', async () => {
    (axios.get as jest.Mock).mockResolvedValue({ data: 'ATOM      1  N   MET A   1' });

    const structures = await loadStructures([
      artifact({ id: 's1', relativePath: 'fold/ranked_0.pdb' }),
      artifact({ id: 's2', relativePath: 'fold/model.cif' }),
      artifact({ id: 'f1', relativePath: 'fold/scores.csv' }),
    ]);

    expect(structures.map((s) => [s.name, s.format])).toEqual([
      ['ranked_0.pdb', 'pdb'],
      ['model.cif', 'cif'],
    ]);
    expect(structures[0].data).toContain('ATOM');
  });

  it('leaves a structure too large to draw as a download, and survives a failed read', async () => {
    (axios.get as jest.Mock).mockRejectedValue(new Error('404'));

    expect(
      await loadStructures([artifact({ relativePath: 'fold/huge.pdb', byteSize: 9e7 })]),
    ).toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();

    expect(await loadStructures([artifact({ relativePath: 'fold/model.pdb' })])).toEqual([]);
  });
});
