const express = require('express');
const { createRoihuHandlers, roihuConfig } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');

/**
 * The signed-in user's own Reports sessions: a Slurm job on CSC's Roihu for each report, or a
 * machine of their own attached with a one-time pairing code, which serves every report.
 * Session requests name their report (`?report=`, or `report` in a launch's body).
 */
const router = express.Router();
const handlers = createRoihuHandlers({ config: () => roihuConfig(), fetch });
// An attached machine has no login; its one-time pairing code is the credential.
router.post('/attach/claim', handlers.claimPairing);
router.use(requireJwtAuth);
router.get('/session', handlers.getSession);
router.get('/sessions', handlers.listSessions);
router.post('/session', handlers.launchSession);
router.post('/session/open', handlers.openSession);
router.delete('/session', handlers.stopSession);
router.post('/attach', handlers.startPairing);
router.post('/attach/link', handlers.linkMachine);

module.exports = router;
