const { isEnabled, NoteError, withContextAnchorSelect } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { Constants, ViolationTypes, Time } = require('librechat-data-provider');
const denyRequest = require('~/server/middleware/denyRequest');
const { logViolation, getLogStores } = require('~/cache');
const { searchConversation } = require('~/models');

const { USE_REDIS, CONVO_ACCESS_VIOLATION_SCORE: score = 0 } = process.env ?? {};

/**
 * Helper function to get conversationId from different request body structures.
 * @param {Object} body - The request body.
 * @returns {string|undefined} The conversationId.
 */
const getConversationId = (body) => {
  return body.conversationId ?? body.arg?.conversationId;
};

/** The conversation `overrideConvoId` (`<id>__<index>`) names: the run is saved and made there. */
const getOverrideId = ({ overrideConvoId }) =>
  typeof overrideConvoId === 'string' && overrideConvoId !== ''
    ? overrideConvoId.split(Constants.COMMON_DIVIDER, 1)[0]
    : undefined;

/**
 * Answers a request for another user's conversation, or for a new one under an id the app does
 * not make or that names somebody else's note: an expired note leaves its cells and folder.
 * @returns {Promise<boolean>} Whether the request was answered.
 */
const refuseConversation = async (req, res, conversationId, conversation, userId) => {
  if (!conversation) {
    const { assertOwnOrNewNote } = require('~/server/services/NoteCells/service');
    try {
      await assertOwnOrNewNote(conversationId, userId);
      return false;
    } catch (error) {
      if (!(error instanceof NoteError)) {
        throw error;
      }
      res.status(error.status).json({ error: error.message });
      return true;
    }
  }
  if (conversation.user === userId) {
    return false;
  }
  const type = ViolationTypes.CONVO_ACCESS;
  const errorMessage = { type, error: 'User not authorized for this conversation' };
  if (getLogStores(type)) {
    await logViolation(req, res, type, errorMessage, score);
  }
  await denyRequest(req, res, errorMessage, false);
  return true;
};

/**
 * Middleware to validate user's authorization for a conversation.
 *
 * This middleware checks if a user has the right to access a specific conversation.
 * If the user doesn't have access, an error is returned. A conversation that doesn't exist is a new
 * one, allowed under an id the app makes. If the access is valid, the request proceeds.
 * If the `cache` store is not available, the middleware will skip its logic.
 *
 * @function
 * @param {ServerRequest} req - Express request object containing user information.
 * @param {Express.Response} res - Express response object.
 * @param {function} next - Express next middleware function.
 * @throws {Error} Throws an error if the user doesn't have access to the conversation.
 */
const checkConvoAccess = async (req, res, next, select) => {
  const namespace = ViolationTypes.CONVO_ACCESS;
  const cache = getLogStores(namespace);

  const conversationId = getConversationId(req.body);
  const overrideId = getOverrideId(req.body);
  const userId = req.user?.id ?? req.user?._id ?? '';
  const key = `${isEnabled(USE_REDIS) ? namespace : ''}:${userId}:${conversationId}`;

  try {
    if (overrideId !== undefined) {
      const target = await searchConversation(overrideId);
      if (await refuseConversation(req, res, overrideId, target, userId)) {
        return;
      }
    }

    if (!conversationId || conversationId === Constants.NEW_CONVO) {
      req.resolvedConversation = null;
      return next();
    }

    if (cache) {
      const cachedAccess = await cache.get(key);
      // An access marker contains no retention policy. Resolve it once at admission
      // when independent deadlines are active, then reuse the document downstream.
      const needsRetention =
        req.config?.interfaceConfig?.retentionMode === 'all' &&
        req.config.interfaceConfig.generalChatRetention !== undefined;
      if (cachedAccess === 'authorized' && !needsRetention) {
        return next();
      }
    }

    /** One read serves the subagent guard, agent initialization, and the first save via
     *  `req.resolvedConversation`. `messages` is the only unbounded field and no consumer
     *  reads it, so it stays excluded — ownership is not yet known at this point. */
    const conversation = await searchConversation(conversationId, select);

    if (await refuseConversation(req, res, conversationId, conversation, userId)) {
      return;
    }

    if (!conversation) {
      req.resolvedConversation = null;
      return next();
    }

    if (cache) {
      /** The marker only short-circuits the next check; the violations store is file-backed
       *  without Redis and its debounced write takes ~100ms, so it must not gate this request. */
      cache.set(key, 'authorized', Time.TEN_MINUTES).catch((error) => {
        logger.warn('[validateConvoAccess] Failed to cache conversation access', error);
      });
    }
    req.resolvedConversation = conversation;
    next();
  } catch (error) {
    console.error('Error validating conversation access:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const validateConvoAccess = (req, res, next) =>
  checkConvoAccess(req, res, next, '-messages +sessionStarted');

/** Chat ingress: the turn context anchor is read with the conversation, not in a read of its own. */
const validateChatConvoAccess = (req, res, next) =>
  checkConvoAccess(
    req,
    res,
    next,
    withContextAnchorSelect(req.config, '-messages +sessionStarted'),
  );

module.exports = validateConvoAccess;
module.exports.validateChatConvoAccess = validateChatConvoAccess;
