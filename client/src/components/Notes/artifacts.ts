import axios from 'axios';
import {
  isStructure,
  withFramePolicy,
  structureFormat,
  isInteractivePage,
} from 'librechat-data-provider';
import type { NoteArtifact } from '~/data-provider/Notes/notesCellsApi';
import type { InteractivePage, NoteStructure } from './types';

/**
 * A page larger than this is offered for download instead of shown: it is the reader's browser
 * that would have to hold it, and the engine caps what it saves at the same size.
 */
const MAX_PAGE_BYTES = 25_000_000;
/** A structure larger than this is offered for download instead of shown. */
const MAX_STRUCTURE_BYTES = 20_000_000;
/** Structures shown under one cell; the rest stay download links. */
const MAX_STRUCTURES = 4;

const name = (artifact: NoteArtifact) =>
  artifact.relativePath.split('/').pop() || artifact.relativePath;

/** An interactive output the engine captured, or a page the cell saved itself. */
const isPage = (artifact: NoteArtifact) =>
  !!artifact.contentUrl &&
  (artifact.artifactType === 'widget' ||
    (artifact.artifactType === 'file' && isInteractivePage(artifact.relativePath)));

/**
 * The run's interactive figures, each as a blob the frame loads. The page is read through the
 * signed-in artifact route, as plots are, and the frame's policy goes in before anything in it
 * runs. The caller owns the blob URLs and revokes them.
 */
export async function loadPages(artifacts: NoteArtifact[]): Promise<InteractivePage[]> {
  const pages: InteractivePage[] = [];
  for (const artifact of artifacts.filter(isPage)) {
    const page: InteractivePage = {
      id: artifact.id,
      name: name(artifact),
      bytes: artifact.byteSize,
      downloadUrl: artifact.contentUrl ?? undefined,
    };
    if (artifact.byteSize > MAX_PAGE_BYTES) {
      pages.push({ ...page, unavailable: 'too_large' });
      continue;
    }
    try {
      const res = await axios.get<string>(artifact.contentUrl!, { responseType: 'text' });
      const html = withFramePolicy(String(res.data));
      page.url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    } catch {
      page.unavailable = 'failed';
    }
    pages.push(page);
  }
  return pages;
}

/** The structures the run wrote, read as text for the viewer. */
export async function loadStructures(artifacts: NoteArtifact[]): Promise<NoteStructure[]> {
  const found = artifacts.filter(
    (artifact) =>
      artifact.artifactType === 'file' &&
      !!artifact.contentUrl &&
      isStructure(artifact.relativePath) &&
      artifact.byteSize <= MAX_STRUCTURE_BYTES,
  );
  const structures: NoteStructure[] = [];
  for (const artifact of found.slice(0, MAX_STRUCTURES)) {
    try {
      const res = await axios.get<string>(artifact.contentUrl!, { responseType: 'text' });
      structures.push({
        id: artifact.id,
        name: name(artifact),
        format: structureFormat(artifact.relativePath),
        data: String(res.data),
        downloadUrl: artifact.contentUrl ?? undefined,
      });
    } catch {
      /* the file stays a download link under the cell */
    }
  }
  return structures;
}
