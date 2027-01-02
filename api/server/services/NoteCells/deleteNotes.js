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
const { checkEngineHealth, deleteNoteFolder, deleteUserReportFolders } = require('./engineClient');

/**
 * Delete what notes keep beyond their conversations and messages: each cell with its code
 * revisions, runs, run events and outputs, each code review with its comments, and the note's
 * folder on the engine (code, results, figures, uploaded files and saved R session). Folders go
 * before the cells, so an engine that cannot be reached leaves the records that name them for a
 * second attempt. Reviews have nothing on the engine and do not wait for it.
 *
 * Add-ons are told of each note of the user's that is gone, also when its folder could not be
 * removed: its conversation is deleted already, so nothing would tell them later.
 *
 * @param {string} userId
 * @param {string[]} conversationIds the deleted notes
 * @param {object} [options]
 * @param {boolean} [options.everyNote] also every other note of the user's, while their
 *   conversations still exist: a note whose folder stays is left to the second attempt
 * @param {boolean} [options.found] false when no conversation of the user's had the id they
 *   gave, which then names a note only if it has cells of theirs
 */
async function deleteNoteData(userId, conversationIds, { everyNote = false, found = true } = {}) {
  const scope = everyNote
    ? { user: userId }
    : { user: userId, conversationId: { $in: conversationIds } };
  await Promise.all([NoteReviewComment.deleteMany(scope), NoteReview.deleteMany(scope)]);
  const withCells = new Set(await NoteCell.distinct('conversationId', scope));
  const notes = new Set([...conversationIds, ...withCells]);
  // A folder is named by the note id alone: never one that another user's note uses.
  const othersOnly = { conversationId: { $in: [...notes] }, user: { $ne: userId } };
  const others = new Set([
    ...(await mongoose.models.Conversation.distinct('conversationId', othersOnly)),
    ...(await NoteCell.distinct('conversationId', othersOnly)),
  ]);
  /** The first failure. The folders after it go all the same, while the engine still answers. */
  let failure;
  let engineAnswers = true;
  for (const id of notes) {
    if (others.has(id)) {
      continue;
    }
    let filesLeft = true;
    if (engineAnswers) {
      try {
        await deleteNoteFolder(id);
        filesLeft = false;
      } catch (error) {
        failure ??= error;
        engineAnswers = (await checkEngineHealth()) == null;
      }
    }
    if ((found || withCells.has(id)) && !(filesLeft && everyNote)) {
      emitNoteEvent('note.deleted', { userId, conversationId: id, filesLeft });
    }
  }
  if (failure) {
    throw failure;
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
