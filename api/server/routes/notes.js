const express = require('express');
const { pipeline } = require('stream');
const { NOTE_FRAME_CSP } = require('librechat-data-provider');
const { NoteError, guardConversationWrite, refuseConversationWrite } = require('@librechat/api');
const { logger, renameNote } = require('@librechat/data-schemas');
const optionalJwtAuth = require('~/server/middleware/optionalJwtAuth');
const canAccessSharedNote = require('~/server/middleware/canAccessSharedNote');
const noteCells = require('~/server/services/NoteCells/service');
const { checkCitations } = require('~/server/services/NoteCells/engineClient');
const { getMessages } = require('~/models');

const router = express.Router({ mergeParams: true });

const getUserId = (req) => req.user?.id ?? req.user?._id?.toString() ?? '';

/** Lets an add-on refuse this write to the note. */
const guardNoteWrite = (kind) => guardConversationWrite(kind, (req) => req.noteConversationId);

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function sendError(res, err) {
  const status = err.status || 500;
  const code = err instanceof NoteError ? err.code : undefined;
  return res.status(status).json({ error: err.message || 'Internal error', ...(code && { code }) });
}

function withArtifactUrls(conversationId, cellId, executionId, payload) {
  if (!payload) {
    return payload;
  }
  const base = `/api/notes/${encodeURIComponent(conversationId)}/cells/${encodeURIComponent(cellId)}/executions/${encodeURIComponent(executionId)}/artifacts`;
  if (Array.isArray(payload.artifacts)) {
    payload.artifacts = payload.artifacts.map((a) => ({
      ...a,
      contentUrl: `${base}/${encodeURIComponent(a.id)}/content`,
    }));
  }
  return payload;
}

/** Artifacts this route never renders itself: the page fetches them and shows them. */
const SAVED = new Set(['file', 'widget']);
/** Content a browser would run scripts in, were it to render the response. */
const MARKUP = /^\s*(text\/html|application\/xhtml\+xml|image\/svg\+xml)\b/i;

/**
 * Names the download. A file the run wrote is saved, never shown in the page; so is an
 * interactive output, which is a page of the user's own code and must not run on this origin.
 * The plain `filename` keeps ASCII only and `filename*` carries the real name (RFC 5987).
 */
function contentDisposition(artifact) {
  const name = (artifact.relativePath || 'artifact').split('/').pop() || 'artifact';
  const type = SAVED.has(artifact.artifactType) ? 'attachment' : 'inline';
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** A run's figures and tables reach a share's viewers only when the share includes files. */
function executionForViewer(req, execution) {
  if (!execution || !req.noteShare || req.noteShare.includeFiles) {
    return execution;
  }
  return { ...execution, artifacts: [], filesTruncated: false };
}

/** A shared view reads cells by shareId; the share keeps the note's own conversation id hidden. */
function forViewer(req, cell) {
  if (!req.noteIsShared) {
    return cell;
  }
  const { conversationId: _conversationId, ...visible } = cell;
  if (visible.latestExecution) {
    visible.latestExecution = executionForViewer(req, visible.latestExecution);
  }
  return visible;
}

/** Puts the shareId for the note's own id in every JSON answer, as in a figure's address. */
function hideNoteId(req, res) {
  const { noteConversationId } = req;
  const shareId = req.params.conversationId;
  const send = res.json.bind(res);
  res.json = (body) => send(renameNote(body, noteConversationId, shareId));
}

/** True when the request comes through a share that does not show this cell. */
function hiddenByShare(req, cellId) {
  return req.noteShare != null && !req.noteShare.cellIds.has(String(cellId));
}

/** A share shows only the cells and reviews its messages reference, up to its target message. */
async function loadShareScope(req, res, next) {
  const scope = await noteCells.getShareScope(req.params.conversationId);
  if (!scope) {
    return res.status(404).json({ error: 'Conversation not found' });
  }
  req.noteShare = scope;
  return next();
}

const authed = express.Router({ mergeParams: true });
authed.use(optionalJwtAuth);

authed.use(
  asyncHandler(async (req, res, next) => {
    const userId = getUserId(req);
    const conversationId = req.params.conversationId;
    const isReadOnly = req.method === 'GET' || req.method === 'HEAD';

    if (!isReadOnly && !userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    let access;
    try {
      access = await noteCells.assertConversationAccess(conversationId, userId, {
        readOnly: isReadOnly,
      });
    } catch (err) {
      if (
        err.status === 404 &&
        req.method === 'POST' &&
        (req.path === '/cells' || req.path.endsWith('/cells')) &&
        userId
      ) {
        await noteCells.assertOwnOrNewNote(conversationId, userId);
        req.noteUserId = userId;
        req.noteConversationId = conversationId;
        return next();
      }
      return sendError(res, err);
    }
    req.noteUserId = access.userId;
    req.noteConversationId = access.conversationId;
    req.noteIsShared = access.isShared === true;
    if (!req.noteIsShared) {
      return next();
    }
    hideNoteId(req, res);
    // A share opens to whom the share page opens (public, signed in, or named people).
    return canAccessSharedNote(req, res, () => loadShareScope(req, res, next).catch(next));
  }),
);

/** The reply's own text: the message text and its text parts, not tool calls or their output. */
function replyText(message) {
  const parts = Array.isArray(message.content) ? message.content : [];
  const texts = parts
    .filter((part) => part?.type === 'text')
    .map((part) => (typeof part.text === 'string' ? part.text : (part.text?.value ?? '')));
  return [message.text ?? '', ...texts].join('\n');
}

/**
 * The cited papers no search returned. A copy of a shared note can lack the note's search log, and
 * then the searches its messages show still count.
 */
async function notFoundPapers(conversationId, unmatched) {
  const messages = await getMessages(
    { conversationId, 'content.tool_call.name': /^search_literature/ },
    'content',
    { sort: false },
  );
  const shown = messages.flatMap(({ content }) =>
    content.map((part) => part?.tool_call).filter((call) => /^search_literature/.test(call?.name)),
  );
  // The line of a found paper; the output also repeats the query, which may name any other.
  const found = shown.flatMap(({ output }) => [
    ...String(output ?? '').matchAll(/\b(?:DOI|PMID): (\S+) \|/g),
  ]);
  const ids = new Set(found.map(([, value]) => value.toLowerCase()));
  return unmatched.filter(({ value }) => !ids.has(value.toLowerCase()));
}

/**
 * Which papers a reply cites, and whether this note's literature searches returned them. For the
 * note's owner only: a share gives its messages other ids, and may leave this one out.
 */
authed.get(
  '/messages/:messageId/citations',
  asyncHandler(async (req, res) => {
    const [message] = req.noteIsShared
      ? []
      : await getMessages(
          { conversationId: req.noteConversationId, messageId: req.params.messageId },
          'text content isCreatedByUser',
          { sort: false, limit: 1 },
        );
    if (!message || message.isCreatedByUser) {
      return res.status(404).json({ error: 'Message not found' });
    }
    try {
      const papers = await checkCitations(req.noteConversationId, replyText(message));
      if (papers.unmatched?.length) {
        papers.unmatched = await notFoundPapers(req.noteConversationId, papers.unmatched);
      }
      return res.json(papers);
    } catch (err) {
      logger.warn('[notes] Citation check failed:', err.message);
      return sendError(res, err);
    }
  }),
);

authed.param('cellId', (req, res, next, cellId) => {
  if (hiddenByShare(req, cellId)) {
    return res.status(404).json({ error: 'Cell not found' });
  }
  return next();
});

authed.get(
  '/cells',
  asyncHandler(async (req, res) => {
    const { blockKey } = req.query;
    if (blockKey != null) {
      if (typeof blockKey !== 'string' || !blockKey) {
        return res.status(400).json({ error: 'blockKey must be a string' });
      }
      const cell = await noteCells.getCellByBlockKey(
        req.noteConversationId,
        req.noteUserId,
        blockKey,
      );
      if (hiddenByShare(req, cell.id)) {
        return res.status(404).json({ error: 'Cell not found' });
      }
      if (cell.latestExecution) {
        withArtifactUrls(
          req.params.conversationId,
          cell.id,
          cell.latestExecution.id,
          cell.latestExecution,
        );
      }
      return res.json(forViewer(req, cell));
    }
    const cells = await noteCells.listCells(
      req.noteConversationId,
      req.noteUserId,
      req.noteShare?.cellIds,
    );
    for (const cell of cells) {
      if (cell.latestExecution) {
        withArtifactUrls(
          req.params.conversationId,
          cell.id,
          cell.latestExecution.id,
          cell.latestExecution,
        );
      }
    }
    res.json({ cells: cells.map((cell) => forViewer(req, cell)) });
  }),
);

/** Finds a card's cell; an add-on is asked only when the cell would be added to the note. */
authed.post(
  '/cells',
  asyncHandler(async (req, res) => {
    const { content, messageId, blockKey, cellId, language } = req.body || {};
    const cell = await noteCells.findOrCreateCell(
      {
        conversationId: req.noteConversationId,
        userId: req.noteUserId,
        cellId,
        messageId: messageId || null,
        blockKey: blockKey || null,
        content: content || '',
        language,
      },
      async () => !(await refuseConversationWrite(req, res, req.noteConversationId, 'note.revise')),
    );
    if (cell) {
      res.status(201).json(cell);
    }
  }),
);

authed.get(
  '/cells/:cellId',
  asyncHandler(async (req, res) => {
    const cell = await noteCells.getCell(req.noteConversationId, req.noteUserId, req.params.cellId);
    if (cell.latestExecution) {
      withArtifactUrls(
        req.params.conversationId,
        cell.id,
        cell.latestExecution.id,
        cell.latestExecution,
      );
    }
    res.json(forViewer(req, cell));
  }),
);

authed.post(
  '/cells/:cellId/revisions',
  guardNoteWrite('note.revise'),
  asyncHandler(async (req, res) => {
    const revision = await noteCells.appendRevision({
      conversationId: req.noteConversationId,
      userId: req.noteUserId,
      cellId: req.params.cellId,
      content: req.body?.content ?? '',
      language: req.body?.language,
    });
    res.status(201).json(revision);
  }),
);

authed.post(
  '/cells/:cellId/execute',
  guardNoteWrite('note.execute'),
  asyncHandler(async (req, res) => {
    const execution = await noteCells.executeCell({
      conversationId: req.noteConversationId,
      userId: req.noteUserId,
      cellId: req.params.cellId,
      revisionId: req.body?.revisionId || null,
      timeoutSeconds: Number(req.body?.timeout_seconds) || 600,
    });
    res.status(202).json(execution);
  }),
);

authed.get(
  '/cells/:cellId/executions',
  asyncHandler(async (req, res) => {
    const executions = await noteCells.listExecutions(
      req.noteConversationId,
      req.noteUserId,
      req.params.cellId,
    );
    res.json({ executions });
  }),
);

authed.post(
  '/cells/:cellId/executions/:executionId/cancel',
  asyncHandler(async (req, res) => {
    const execution = await noteCells.cancelExecution(
      req.noteConversationId,
      req.noteUserId,
      req.params.cellId,
      req.params.executionId,
    );
    res.json(execution);
  }),
);

authed.get(
  '/cells/:cellId/executions/:executionId',
  asyncHandler(async (req, res) => {
    const execution = await noteCells.getExecution(
      req.noteConversationId,
      req.noteUserId,
      req.params.cellId,
      req.params.executionId,
    );
    withArtifactUrls(
      req.params.conversationId,
      req.params.cellId,
      req.params.executionId,
      execution,
    );
    res.json(executionForViewer(req, execution));
  }),
);

authed.get(
  '/cells/:cellId/executions/:executionId/events',
  asyncHandler(async (req, res) => {
    const after = Number(req.query.after_sequence) || 0;
    const events = await noteCells.listEvents(
      req.noteConversationId,
      req.noteUserId,
      req.params.cellId,
      req.params.executionId,
      after,
    );
    res.json({ events });
  }),
);

authed.get(
  '/cells/:cellId/executions/:executionId/artifacts/:artifactId/content',
  asyncHandler(async (req, res) => {
    if (req.noteShare && !req.noteShare.includeFiles) {
      return res.status(404).json({ error: 'Artifact not found' });
    }
    const content = await noteCells.getArtifactContent(
      req.noteConversationId,
      req.noteUserId,
      req.params.cellId,
      req.params.executionId,
      req.params.artifactId,
    );
    res.setHeader('Content-Type', content.contentType);
    res.setHeader('Content-Disposition', contentDisposition(content.artifact));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Belt and braces for a page of the user's own code: were a browser to render this response
    // anyway, `sandbox` leaves it on an opaque origin, with no reach into the app. Keyed on the
    // type as well, so a page a cell saved as a plain file gets it too.
    if (content.artifact.artifactType === 'widget' || MARKUP.test(content.contentType)) {
      res.setHeader('Content-Security-Policy', `sandbox; ${NOTE_FRAME_CSP}`);
    }
    if (!content.stream) {
      return res.send(content.buffer);
    }
    if (content.contentLength) {
      res.setHeader('Content-Length', content.contentLength);
    }
    // A failure mid-file can only cut the download short; the headers are already sent.
    pipeline(content.stream, res, (err) => {
      if (err) {
        logger.warn(`[NoteCells] file download stopped: ${err.message}`);
      }
    });
  }),
);

/** Code reviews. A share's viewer sees those it refers to, without marks or removed comments. */
authed.param('reviewId', (req, res, next, reviewId) => {
  if (req.noteShare != null && !req.noteShare.reviewIds?.has(String(reviewId).toLowerCase())) {
    return res.status(404).json({ error: 'Review not found' });
  }
  return next();
});

authed.get(
  '/reviews',
  asyncHandler(async (req, res) => {
    const reviews = await noteCells.listReviews(
      req.noteConversationId,
      req.noteUserId,
      req.noteShare,
    );
    res.json({ reviews });
  }),
);

authed.get(
  '/reviews/:reviewId',
  asyncHandler(async (req, res) => {
    const review = await noteCells.getReview(
      req.noteConversationId,
      req.noteUserId,
      req.params.reviewId,
      { forViewer: req.noteIsShared },
    );
    res.json(review);
  }),
);

authed.post(
  '/reviews/:reviewId/comments',
  guardNoteWrite('note.revise'),
  asyncHandler(async (req, res) => {
    const comment = await noteCells.addReviewComment(
      req.noteConversationId,
      req.noteUserId,
      req.params.reviewId,
      req.body,
    );
    res.status(201).json(comment);
  }),
);

authed.patch(
  '/reviews/:reviewId/comments/:commentId',
  guardNoteWrite('note.revise'),
  asyncHandler(async (req, res) => {
    const comment = await noteCells.updateReviewComment(
      req.noteConversationId,
      req.noteUserId,
      req.params.reviewId,
      req.params.commentId,
      req.body,
    );
    res.json(comment);
  }),
);

authed.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  return sendError(res, err);
});

router.use('/:conversationId', authed);

module.exports = router;
