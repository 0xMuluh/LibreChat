const express = require('express');
const { createRoihuHandlers, roihuConfig, emitReportEvent } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { createReportPublishing, settings } = require('~/server/services/ReportPublishing');
const { createReportSnapshots, SWEEP_MS } = require('~/server/services/ReportPublishing/snapshots');
const db = require('~/models');

/**
 * The signed-in user's own Reports sessions: a Slurm job on CSC's Roihu for each report, or a
 * machine of their own attached with a one-time pairing code, which serves every report.
 * Session requests name their report (`?report=`, or `report` in a launch's body).
 */
const router = express.Router();
const handlers = createRoihuHandlers({
  config: () => roihuConfig(),
  fetch,
  getChatProject: db.getOwnedChatProject,
  onEvent: emitReportEvent,
});
// The last rendered version of each report, kept so it can be read while no session runs.
const snapshots = createReportSnapshots({
  publishing: createReportPublishing({
    getChatProject: db.getOwnedChatProject,
    getUserById: db.getUserById,
  }),
  config: () => (settings() ? roihuConfig() : null),
  fetch,
});
const sweep = setInterval(() => snapshots.sweep(), SWEEP_MS);
sweep.unref();
// An attached machine has no login; its one-time pairing code is the credential.
router.post('/attach/claim', handlers.claimPairing);
router.use(requireJwtAuth);
router.get('/session', handlers.getSession);
router.get('/sessions', handlers.listSessions);
router.post('/session', handlers.launchSession);
router.post('/session/open', handlers.openSession);
router.delete('/session', async (req, res) => {
  const report = typeof req.query.report === 'string' ? req.query.report : '';
  if (/^[a-f0-9]{24}$/.test(report)) {
    await snapshots.beforeStop(req.user.id, report);
  }
  return handlers.stopSession(req, res);
});
router.post('/attach', handlers.startPairing);
router.post('/attach/link', handlers.linkMachine);

module.exports = router;
