export interface TablePreview {
  file: string;
  rows: number;
  cols: number;
  markdown: string;
  url?: string;
}

/** An interactive figure a run saved as one self-contained page, shown under its cell. */
export interface InteractivePage {
  id: string;
  name: string;
  /** The page, with the frame's policy first, as the frame's document; absent when not shown. */
  html?: string;
  /** Why the page is not shown: it is too large, or reading it failed. */
  unavailable?: 'too_large' | 'failed';
  downloadUrl?: string;
}

/** What a run saved that the cell shows, and how many more it left as downloads. */
export interface Shown<T> {
  items: T[];
  skipped: number;
}

/** A molecular structure a run wrote, shown in the note's viewer. */
export interface NoteStructure {
  id: string;
  name: string;
  format: 'pdb' | 'cif';
  data: string;
  downloadUrl?: string;
}

export interface RCellBlockProps {
  initialCode: string;
  initialOutput?: string;
  initialPlots?: string[];
  initialTables?: TablePreview[];
  isAgentGenerated?: boolean;
  isParentRunning?: boolean;
  cellId?: string;
  executionId?: string;
  blockKey?: string;
}
