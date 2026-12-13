const mongoose = require('mongoose');
const { createNoteService, emitNoteEvent, checkConversationWrite } = require('@librechat/api');
const { getSharedLinkSource, getMessages } = require('~/models');
const models = require('./models');
const {
  startExecution,
  getExecutionStatus,
  fetchArtifactFromEngine,
  streamArtifactFromEngine,
  signalCancel,
  engineUnreachableError,
} = require('./engineClient');
const { bridgeConversationFiles } = require('./noteDataBridge');

module.exports = createNoteService({
  models,
  getConversationModel: () => mongoose.models.Conversation,
  getSharedLinkModel: () => mongoose.models.SharedLink,
  getSharedLinkSource,
  getMessageConversation: async (messageId, userId) => {
    const [message] = await getMessages({ messageId, user: userId }, 'conversationId', {
      sort: false,
      limit: 1,
    });
    return message?.conversationId ?? null;
  },
  startExecution,
  getExecutionStatus,
  fetchArtifactFromEngine,
  streamArtifactFromEngine,
  signalCancel,
  engineUnreachableError,
  bridgeConversationFiles,
  onEvent: emitNoteEvent,
  checkWrite: checkConversationWrite,
});
