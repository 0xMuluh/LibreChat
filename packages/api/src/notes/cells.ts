import { isValidObjectId } from 'mongoose';
import type { NoteModels, NoteDependencies, CellInput, RevisionInput } from './serviceTypes';
import type { SerializedCell, SerializedRevision } from './serialization';
import {
  serializeCell,
  serializeRevision,
  serializeExecution,
  serializeArtifact,
} from './serialization';
import { cellLanguage } from './mcp';
import { NoteError } from './errors';
export interface CellStore {
  createCell(input: CellInput): Promise<SerializedCell>;
  /** Finds the cell, or creates it unless `canCreate` says no, which returns null. */
  findOrCreateCell(
    input: CellInput,
    canCreate?: () => Promise<boolean>,
  ): Promise<SerializedCell | null>;
  /** All of the note's cells, or only `onlyCellIds` when given. */
  listCells(
    conversationId: string,
    userId: string,
    onlyCellIds?: Iterable<string>,
  ): Promise<SerializedCell[]>;
  getCell(conversationId: string, userId: string, cellId: string): Promise<SerializedCell>;
  /** The cell an agent tool call made, by the key the page computes for its card. */
  getCellByBlockKey(
    conversationId: string,
    userId: string,
    blockKey: string,
  ): Promise<SerializedCell>;
  appendRevision(input: RevisionInput): Promise<SerializedRevision>;
}
export function createCellStore(
  models: NoteModels,
  getMessageConversation?: NoteDependencies['getMessageConversation'],
  onEvent?: NoteDependencies['onEvent'],
): CellStore {
  const { NoteCell, NoteCellRevision, NoteCellExecution, NoteExecutionArtifact } = models;
  async function createCell({
    conversationId,
    userId,
    content = '',
    messageId = null,
    blockKey = null,
    position = 0,
    language,
  }: CellInput) {
    const savedLanguage = cellLanguage(language) || 'r';
    const cell = await NoteCell.create({
      conversationId,
      user: userId,
      messageId,
      blockKey,
      position,
      status: 'active',
    });

    const revision = await NoteCellRevision.create({
      cellId: cell._id,
      conversationId,
      user: userId,
      revision: 1,
      language: savedLanguage,
      content: content || '',
    });

    cell.latestRevisionId = revision._id;
    await cell.save();
    onEvent?.('note.cell.created', {
      conversationId,
      userId,
      cellId: String(cell._id),
      language: revision.language,
    });

    return serializeCell(cell, revision);
  }

  async function findOrCreateCell(
    {
      conversationId,
      userId,
      cellId = null,
      messageId = null,
      blockKey = null,
      content = '',
      language,
    }: CellInput,
    canCreate?: () => Promise<boolean>,
  ) {
    if (cellId && isValidObjectId(cellId)) {
      const cell = await NoteCell.findOne({ _id: cellId, conversationId, user: userId });
      if (cell) {
        const revision = cell.latestRevisionId
          ? await NoteCellRevision.findById(cell.latestRevisionId)
          : null;
        return serializeCell(cell, revision);
      }
    }

    if (messageId && blockKey) {
      // An agent's cell is saved without a message id. A stopped answer does not say which cell it
      // ran, so the cell is found by its tool call here; the one with the latest run comes first.
      const existing = await NoteCell.findOne({
        conversationId,
        user: userId,
        messageId: { $in: [messageId, null] },
        blockKey,
      }).sort({ latestExecutionId: -1 });
      if (existing) {
        const revision = existing.latestRevisionId
          ? await NoteCellRevision.findById(existing.latestRevisionId)
          : null;
        return serializeCell(existing, revision);
      }
    }

    // A page switching notes renders the old note's cards under the new note's id for a moment.
    // A message not saved yet (a reply still streaming) may still get its cell.
    if (messageId && getMessageConversation) {
      const owner = await getMessageConversation(messageId, userId);
      if (owner && owner !== conversationId) {
        throw new NoteError('The message belongs to another note', 409, 'message_in_other_note');
      }
    }

    if (canCreate && !(await canCreate())) {
      return null;
    }
    return createCell({ conversationId, userId, content, messageId, blockKey, language });
  }

  async function listCells(conversationId: string, userId: string, onlyCellIds?: Iterable<string>) {
    const cells = await NoteCell.find({
      conversationId,
      user: userId,
      ...(onlyCellIds ? { _id: { $in: [...onlyCellIds] } } : {}),
    }).sort({ position: 1, createdAt: 1 });
    const out = [];
    for (const cell of cells) {
      const revision = cell.latestRevisionId
        ? await NoteCellRevision.findById(cell.latestRevisionId).lean()
        : null;
      let execution = null;
      let artifacts = undefined;
      if (cell.latestExecutionId) {
        execution = await NoteCellExecution.findById(cell.latestExecutionId).lean();
        if (execution) {
          artifacts = await NoteExecutionArtifact.find({ executionId: execution._id }).lean();
        }
      }
      const serialized = serializeCell(cell, revision, execution);
      if (execution && artifacts) {
        serialized.latestExecution = {
          ...serializeExecution(execution),
          artifacts: artifacts.map(serializeArtifact),
        };
      }
      out.push(serialized);
    }
    return out;
  }

  async function getCell(conversationId: string, userId: string, cellId: string) {
    return loadCell({ _id: cellId, conversationId, user: userId });
  }

  async function getCellByBlockKey(conversationId: string, userId: string, blockKey: string) {
    return loadCell({ conversationId, user: userId, blockKey });
  }

  async function loadCell(filter: {
    _id?: string;
    conversationId: string;
    user: string;
    blockKey?: string;
  }) {
    const cell = await NoteCell.findOne(filter).sort({ updatedAt: -1 });
    if (!cell) {
      throw new NoteError('Cell not found', 404);
    }
    const revision = cell.latestRevisionId
      ? await NoteCellRevision.findById(cell.latestRevisionId)
      : null;
    let execution = null;
    let artifacts;
    if (cell.latestExecutionId) {
      execution = await NoteCellExecution.findById(cell.latestExecutionId);
      if (execution) {
        artifacts = await NoteExecutionArtifact.find({ executionId: execution._id });
      }
    }
    const result = serializeCell(cell, revision, execution);
    if (execution && artifacts) {
      result.latestExecution = {
        ...serializeExecution(execution),
        artifacts: artifacts.map(serializeArtifact),
      };
    }
    return result;
  }

  async function appendRevision({
    conversationId,
    userId,
    cellId,
    content,
    language,
  }: RevisionInput) {
    const requestedLanguage = cellLanguage(language);
    const cell = await NoteCell.findOne({ _id: cellId, conversationId, user: userId });
    if (!cell) {
      throw new NoteError('Cell not found', 404);
    }
    const last = await NoteCellRevision.findOne({ cellId: cell._id }).sort({ revision: -1 });
    const nextRev = (last?.revision || 0) + 1;
    const revision = await NoteCellRevision.create({
      cellId: cell._id,
      conversationId,
      user: userId,
      revision: nextRev,
      // A revision that names no language keeps the cell's.
      language: requestedLanguage || last?.language || 'r',
      content: content ?? '',
    });
    cell.latestRevisionId = revision._id;
    await cell.save();
    onEvent?.('note.cell.revised', {
      conversationId,
      userId,
      cellId: String(cell._id),
      revisionId: String(revision._id),
      language: revision.language,
    });
    return serializeRevision(revision);
  }

  return { createCell, findOrCreateCell, listCells, getCell, getCellByBlockKey, appendRevision };
}
