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

/** Reads one cell of the note the request comes from; never runs anything. */
export type AgentCellReader = (input: {
  conversationId: string;
  cellId: string;
}) => Promise<string>;

/**
 * What a cell holds, for a reader that did not write it: the code of the note's earlier cells
 * (where the data came from), then this cell's code, analysis choices and latest output.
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
    const [revision, execution, earlier] = await Promise.all([
      models.NoteCellRevision.findOne({ _id: cell.latestRevisionId, conversationId })
        .select('content choices')
        .lean(),
      cell.latestExecutionId
        ? models.NoteCellExecution.findOne({ _id: cell.latestExecutionId, conversationId })
            .select('status markdown error')
            .lean()
        : null,
      models.NoteCell.find({ conversationId, _id: { $lt: cell._id } })
        .sort({ _id: -1 })
        .limit(EARLIER_CELLS)
        .select('latestRevisionId')
        .lean(),
    ]);
    const earlierRevisions = await models.NoteCellRevision.find({
      _id: { $in: earlier.map((c) => c.latestRevisionId).filter(Boolean) },
      conversationId,
    })
      .select('cellId content')
      .lean();
    const codeByCell = new Map(earlierRevisions.map((r) => [String(r.cellId), r.content ?? '']));
    const earlierCode = earlier
      .reverse()
      .map((c) => codeByCell.get(String(c._id)))
      .filter((code): code is string => Boolean(code?.trim()))
      .map((code) => `\`\`\`r\n${clip(code, EARLIER_CODE_CHARS)}\n\`\`\``);

    const output = clip(labelEngineFiles(execution?.markdown ?? ''), OUTPUT_CHARS);
    const parts = [
      `[cell_id: "${id}"] status: ${execution?.status ?? 'not run'}`,
      earlierCode.length
        ? `Earlier cells in this note, oldest first (code only):\n${earlierCode.join('\n')}`
        : 'This is the first cell in the note.',
      `This cell's code:\n\`\`\`r\n${revision?.content ?? ''}\n\`\`\``,
      `Analysis choices written with it:\n${revision?.choices?.trim() || '(none)'}`,
      `Latest output:\n${output || '(none)'}`,
    ];
    if (execution?.error) {
      parts.push(`Error: ${execution.error}`);
    }
    return parts.join('\n\n');
  };
}
