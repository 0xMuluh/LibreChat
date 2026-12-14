import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type { Cell, Revision, Execution } from './contracts';
import { labelEngineFiles } from './agent';

/** Earlier cells shown to the reader, newest kept when the note is long. */
const EARLIER_CELLS = 15;
const EARLIER_CODE_CHARS = 1500;
const OUTPUT_CHARS = 12000;

const clip = (text: string, limit: number) =>
  text.length > limit
    ? `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`
    : text;

/** A code block tagged with its cell's language; revisions saved without one are R. */
const fence = (language: string | undefined, code: string) =>
  `\`\`\`${language || 'r'}\n${code}\n\`\`\``;

/** Reads one cell of the note the request comes from; never runs anything. */
export type AgentCellReader = (input: {
  conversationId: string;
  cellId: string;
}) => Promise<string>;

/**
 * What a cell holds, for a reader that did not write it: the code of the note's earlier cells
 * (where the data came from), then the code and analysis choices of this cell's latest run with
 * its output, or of its latest revision when it has not run.
 */
export function createAgentCellReader(models: {
  NoteCell: Model<Cell>;
  NoteCellRevision: Model<Revision>;
  NoteCellExecution: Model<Execution>;
}): AgentCellReader {
  return async function readAgentCell({ conversationId, cellId }) {
    const id = cellId?.trim();
    if (!conversationId || !id || !Types.ObjectId.isValid(id)) {
      return 'No cell with that cell_id in this note.';
    }
    const cell = await models.NoteCell.findOne({ _id: new Types.ObjectId(id), conversationId })
      .select('latestRevisionId latestExecutionId')
      .lean();
    if (!cell?.latestRevisionId) {
      return 'No cell with that cell_id in this note.';
    }
    const [execution, earlier] = await Promise.all([
      cell.latestExecutionId
        ? models.NoteCellExecution.findOne({ _id: cell.latestExecutionId, conversationId })
            .select('revisionId status markdown error')
            .lean()
        : null,
      models.NoteCell.find({ conversationId, _id: { $lt: cell._id } })
        .sort({ _id: -1 })
        .limit(EARLIER_CELLS)
        .select('latestRevisionId')
        .lean(),
    ]);
    const revisionId = execution?.revisionId ?? cell.latestRevisionId;
    const [revision, earlierRevisions] = await Promise.all([
      models.NoteCellRevision.findOne({ _id: revisionId, conversationId })
        .select('language content choices')
        .lean(),
      models.NoteCellRevision.find({
        _id: { $in: earlier.map((c) => c.latestRevisionId).filter(Boolean) },
        conversationId,
      })
        .select('cellId language content')
        .lean(),
    ]);
    const byCell = new Map(earlierRevisions.map((r) => [String(r.cellId), r]));
    const earlierCode = earlier
      .reverse()
      .map((c) => byCell.get(String(c._id)))
      .filter((r): r is NonNullable<typeof r> => Boolean(r?.content?.trim()))
      .map((r) => fence(r.language, clip(r.content, EARLIER_CODE_CHARS)));

    const output = clip(labelEngineFiles(execution?.markdown ?? ''), OUTPUT_CHARS);
    const parts = [
      `[cell_id: "${id}"] status: ${execution?.status ?? 'not run'}`,
      earlierCode.length
        ? `Earlier cells in this note, oldest first (code only):\n${earlierCode.join('\n')}`
        : 'This is the first cell in the note.',
      `This cell's code:\n${fence(revision?.language, revision?.content ?? '')}`,
      `Analysis choices written with it:\n${revision?.choices?.trim() || '(none)'}`,
      `Latest output:\n${output || '(none)'}`,
    ];
    if (String(revisionId) !== String(cell.latestRevisionId)) {
      parts.push(
        'The cell was edited after this run; the newer code has not run and is not shown.',
      );
    }
    if (execution?.error) {
      parts.push(`Error: ${execution.error}`);
    }
    return parts.join('\n\n');
  };
}
