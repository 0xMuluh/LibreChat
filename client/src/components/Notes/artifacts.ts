import axios from 'axios';
import {
  isStructure,
  withFramePolicy,
  structureFormat,
  isInteractivePage,
} from 'librechat-data-provider';
import type { NoteArtifact } from '~/data-provider/Notes/notesCellsApi';
import type { InteractivePage, NoteStructure, Shown } from './types';

/**
 * A page larger than this is offered for download instead of shown: it is the reader's browser
 * that would have to hold it, and the engine and the app cap what they keep and serve at the
 * same size.
 */
const MAX_PAGE_BYTES = 25_000_000;
/** A structure larger than this is offered for download instead of shown. */
const MAX_STRUCTURE_BYTES = 20_000_000;
/** Figures and structures shown under one cell; the rest are counted and stay downloads. */
const MAX_PAGES = 4;
const MAX_STRUCTURES = 4;

class TooLarge extends Error {}

const name = (artifact: NoteArtifact) =>
  artifact.relativePath.split('/').pop() || artifact.relativePath;

/** An interactive output the engine captured, or a page the cell saved itself. */
export const isPageArtifact = (artifact: NoteArtifact): boolean =>
  !!artifact.contentUrl &&
  (artifact.artifactType === 'widget' ||
    (artifact.artifactType === 'file' && isInteractivePage(artifact.relativePath)));

const isStructureArtifact = (artifact: NoteArtifact) =>
  artifact.artifactType === 'file' && !!artifact.contentUrl && isStructure(artifact.relativePath);

/**
 * The artifact's text, read through the signed-in route as plots are, and given up once more
 * than `max` bytes have arrived: the stored size is the run's, and the file may have changed.
 */
async function readText(url: string, max: number): Promise<string> {
  const controller = new AbortController();
  let over = false;
  try {
    const res = await axios.get<string>(url, {
      responseType: 'text',
      signal: controller.signal,
      onDownloadProgress: ({ loaded }) => {
        if (loaded > max) {
          over = true;
          controller.abort();
        }
      },
    });
    return String(res.data);
  } catch (error) {
    // The app refuses a page over the cap itself (413) when it can tell before sending it.
    const refused = (error as { response?: { status?: number } }).response?.status === 413;
    throw over || refused ? new TooLarge() : error;
  }
}

/**
 * The run's interactive figures, each with the page the frame shows as its document. The
 * frame's policy goes in before anything in the page, so it holds before any of it runs.
 */
export async function loadPages(artifacts: NoteArtifact[]): Promise<Shown<InteractivePage>> {
  const found = artifacts.filter(isPageArtifact);
  const pages: InteractivePage[] = [];
  for (const artifact of found.slice(0, MAX_PAGES)) {
    const page: InteractivePage = {
      id: artifact.id,
      name: name(artifact),
      downloadUrl: artifact.contentUrl ?? undefined,
    };
    if (artifact.byteSize > MAX_PAGE_BYTES) {
      pages.push({ ...page, unavailable: 'too_large' });
      continue;
    }
    try {
      page.html = withFramePolicy(await readText(artifact.contentUrl!, MAX_PAGE_BYTES));
    } catch (error) {
      page.unavailable = error instanceof TooLarge ? 'too_large' : 'failed';
    }
    pages.push(page);
  }
  return { items: pages, skipped: found.length - pages.length };
}

/** The structures the run wrote, read as text for the viewer, and how many are not drawn. */
export async function loadStructures(artifacts: NoteArtifact[]): Promise<Shown<NoteStructure>> {
  const found = artifacts.filter(isStructureArtifact);
  const structures: NoteStructure[] = [];
  for (const artifact of found) {
    if (structures.length === MAX_STRUCTURES || artifact.byteSize > MAX_STRUCTURE_BYTES) {
      continue;
    }
    try {
      structures.push({
        id: artifact.id,
        name: name(artifact),
        format: structureFormat(artifact.relativePath),
        data: await readText(artifact.contentUrl!, MAX_STRUCTURE_BYTES),
        downloadUrl: artifact.contentUrl ?? undefined,
      });
    } catch {
      /* counted below; the file stays a download link under the cell */
    }
  }
  return { items: structures, skipped: found.length - structures.length };
}
