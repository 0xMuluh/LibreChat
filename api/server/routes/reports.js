const crypto = require('crypto');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { emitReportEvent } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { createReportPublishing, PublishError } = require('~/server/services/ReportPublishing');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

/**
 * Published reports at /r/<name>/: the author's settings and upload, Caddy's access check, and
 * the pass a signed-in visitor gets for a private report.
 */
const router = express.Router();
const publishing = createReportPublishing({
  getChatProject: db.getOwnedChatProject,
  getUserById: db.getUserById,
  onEvent: emitReportEvent,
});
const purge = setInterval(() => publishing.purgeUnpublished(), 24 * 3600 * 1000);
purge.unref();

function reply(res, error) {
  if (error instanceof PublishError) {
    return res.status(error.status).json({ message: error.message, owner: error.owner });
  }
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ message: 'The site is larger than the publishing limit.' });
  }
  logger.error('[reports] publishing failed', error);
  return res.status(500).json({ message: 'Publishing failed.' });
}

/** Caddy's forward_auth for /r/*; it sends the original path in X-Forwarded-Uri. */
router.get('/check', async (req, res) => {
  try {
    const result = await publishing.check(req.get('X-Forwarded-Uri'), req.get('Cookie'));
    if (result.location) {
      return res.redirect(302, result.location);
    }
    if (result.html) {
      return res.status(result.status).type('html').send(result.html);
    }
    return res.status(result.status).end();
  } catch (error) {
    if (error instanceof PublishError && error.status === 501) {
      return res.status(404).end();
    }
    return reply(res, error);
  }
});

router.use(requireJwtAuth);

router.get('/project/:projectId', async (req, res) => {
  try {
    res.json(await publishing.status(req.user.id, req.params.projectId));
  } catch (error) {
    reply(res, error);
  }
});

/** The report's last rendered version, with the pass its author needs to open it. */
router.get('/project/:projectId/last', async (req, res) => {
  try {
    const { snapshot, cookie } = await publishing.lastVersionPass(req.user, req.params.projectId);
    if (cookie) {
      res.cookie(cookie.name, cookie.value, cookie.options);
    }
    res.json({ snapshot });
  } catch (error) {
    reply(res, error);
  }
});

router.put('/project/:projectId', async (req, res) => {
  try {
    res.json(await publishing.saveSettings(req.user.id, req.params.projectId, req.body));
  } catch (error) {
    reply(res, error);
  }
});

router.post(
  '/project/:projectId/site',
  async (req, res, next) => {
    try {
      const cfg = await publishing.precheck(
        req.user.id,
        req.params.projectId,
        Number(req.get('Content-Length')) || 0,
      );
      multer({
        storage: multer.diskStorage({
          destination: path.join(cfg.dir, 'incoming'),
          filename: (_req, _file, cb) => cb(null, `${crypto.randomBytes(8).toString('hex')}.zip`),
        }),
        limits: { fileSize: cfg.maxBytes, files: 1 },
      }).single('site')(req, res, (error) => (error ? reply(res, error) : next()));
    } catch (error) {
      reply(res, error);
    }
  },
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: 'No site was uploaded.' });
    }
    try {
      let excluded = [];
      try {
        excluded = JSON.parse(req.body?.excluded || '[]');
      } catch {
        excluded = [];
      }
      res.json(
        await publishing.publish(req.user.id, req.params.projectId, req.file.path, excluded),
      );
    } catch (error) {
      reply(res, error);
    }
  },
);

router.delete('/project/:projectId', async (req, res) => {
  try {
    res.json(await publishing.unpublish(req.user.id, req.params.projectId));
  } catch (error) {
    reply(res, error);
  }
});

router.post('/pass/:name', async (req, res) => {
  try {
    const { token } = await publishing.pass(req.user, req.params.name);
    if (token) {
      const cookie = publishing.passCookie(req.params.name, token);
      res.cookie(cookie.name, cookie.value, cookie.options);
    }
    res.json({ url: `/r/${req.params.name}/` });
  } catch (error) {
    reply(res, error);
  }
});

module.exports = router;
