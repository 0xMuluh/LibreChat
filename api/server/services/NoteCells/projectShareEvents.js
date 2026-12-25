const mongoose = require('mongoose');
const { emitNoteEvent } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');

/** Whose note a chat shared with a project is; null when there is no such chat. */
async function findSharedNote(projectId, chatId) {
  try {
    return await mongoose.models.SharedLink.findOne({ _id: chatId, projectId })
      .select('conversationId author')
      .lean();
  } catch (error) {
    // A malformed id, or a failed read: stopping must work without the event.
    logger.warn('[projectShareEvents] Shared note not read', error?.name);
    return null;
  }
}

/**
 * Tells the add-ons when a note is shared with a project and when that ends, as the share routes do
 * for links. `userId` is the note's author, also when the project's owner stops the sharing.
 */
const withShareEvents = ({ shareProjectChat, stopProjectChat }) => ({
  shareProjectChat: async (input) => {
    const result = await shareProjectChat(input);
    if (result.ok) {
      emitNoteEvent('note.share.created', {
        conversationId: input.conversationId,
        userId: input.author,
        shareId: result.value.chatId,
        projectId: input.projectId,
      });
    }
    return result;
  },
  stopProjectChat: async (projectId, chatId, author) => {
    const note = await findSharedNote(projectId, chatId);
    const stopped = await stopProjectChat(projectId, chatId, author);
    if (stopped && note) {
      emitNoteEvent('note.share.removed', {
        conversationId: note.conversationId,
        userId: note.author,
        shareId: chatId,
        projectId,
      });
    }
    return stopped;
  },
});

module.exports = { withShareEvents };
