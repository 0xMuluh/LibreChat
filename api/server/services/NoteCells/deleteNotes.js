const mongoose = require('mongoose');
const { emitNoteEvent } = require('@librechat/api');
const {
  NoteCell,
  NoteCellRevision,
  NoteCellExecution,
  NoteExecutionArtifact,
  NoteExecutionEvent,
  NoteReview,
  NoteReviewComment,
} = require('./models');
const { deleteNoteFolder, deleteUserReportFolders } = require('./engineClient');

/**
 * Delete what notes keep beyond their conversations and messages: each cell with its code
 * revisions, runs, run events and outputs, each code review with its comments, and the note's
 * folder on the engine (code, results, figures, uploaded files and saved R session). Folders go
 * before the cells, so an engine that cannot be reached leaves the records that name them for a
 * second attempt. Reviews have nothing on the engine and do not wait for it.
 *
 * @param {string} userId
 * @param {string[]} conversationIds the deleted notes
 * @param {{ everyNote?: boolean }} [options] also every other note of the user's
 */
async function deleteNoteData(userId, conversationIds, { everyNote = false } = {}) {
  const scope = everyNote
    ? { user: userId }
    : { user: userId, conversationId: { $in: conversationIds } };
  await Promise.all([NoteReviewComment.deleteMany(scope), NoteReview.deleteMany(scope)]);
  const notes = new Set(conversationIds);
  for (const id of await NoteCell.distinct('conversationId', scope)) {
    notes.add(id);
  }
  // A folder is named by the note id alone: never one that another user's note uses.
  const othersOnly = { conversationId: { $in: [...notes] }, user: { $ne: userId } };
  const others = new Set([
    ...(await mongoose.models.Conversation.distinct('conversationId', othersOnly)),
    ...(await NoteCell.distinct('conversationId', othersOnly)),
  ]);
  for (const id of notes) {
    if (!others.has(id)) {
      await deleteNoteFolder(id);
      emitNoteEvent('note.deleted', { userId, conversationId: id });
    }
  }
  const executionIds = await NoteCellExecution.distinct('_id', scope);
  await NoteExecutionEvent.deleteMany({ executionId: { $in: executionIds } });
  await Promise.all([
    NoteExecutionArtifact.deleteMany(scope),
    NoteCellExecution.deleteMany(scope),
    NoteCellRevision.deleteMany(scope),
    NoteCell.deleteMany(scope),
  ]);
}

/**
 * Everything notes and Reports keep for an account: all its notes, including those whose
 * files were uploaded before any cell ran, and its Reports folders. Run before the
 * conversations are erased, which name the notes.
 */
async function deleteAccountNoteData(userId) {
  const conversations = await mongoose.models.Conversation.distinct('conversationId', {
    user: userId,
  });
  await deleteNoteData(userId, conversations, { everyNote: true });
  await deleteUserReportFolders(userId);
}

module.exports = { deleteNoteData, deleteAccountNoteData };
