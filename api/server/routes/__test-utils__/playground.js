const { requestHistoryOptions, sendHistoryReadError } = jest.requireActual(
  '../../../../packages/api/src/messages/history',
);

const unavailable = (_req, res) => res.sendStatus(404);
/** No add-on is loaded here; a spec stands in for one by having this refuse. */
const refuseConversationWrite = jest.fn(async () => false);

module.exports = {
  requestHistoryOptions,
  historyOwnership: jest.requireActual('../../../../packages/api/src/middleware/messageValidation')
    .historyOwnership,
  requirePlayground: unavailable,
  handleMessageEdit: jest.requireActual('../../../../packages/api/src/messages/edit')
    .handleMessageEdit,
  handleMessageSave: jest.requireActual('../../../../packages/api/src/messages/save')
    .handleMessageSave,
  /** No plugin asks to see a message. */
  admitSubmission: async () => ({ ok: true }),
  playgroundHandler: () => unavailable,
  sendHistoryReadError,
  createPlaygroundAuthor: () => unavailable,
  refuseConversationWrite,
  /** Asks the stand-in above, as the real middleware asks the add-ons. */
  guardConversationWrite: (kind, getConversationId) => async (req, res, next) => {
    if (!(await refuseConversationWrite(req, res, getConversationId(req), kind))) {
      next();
    }
  },
};
