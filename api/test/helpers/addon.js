const express = require('express');
const { loadAddons } = require('@librechat/api');

/** Loads a stand-in add-on, as the server loads a real one. */
async function loadAddon(register) {
  process.env.OMICSBASE_ADDONS = 'stand-in';
  try {
    await loadAddons({
      app: express(),
      recordAuditEntry: async () => undefined,
      requireJwtAuth: (_req, _res, next) => next(),
      load: () => ({ register }),
    });
  } finally {
    delete process.env.OMICSBASE_ADDONS;
  }
}

/** Loads a stand-in add-on whose write guard is `guard`. */
const loadWriteGuard = (guard) => loadAddon((ctx) => ctx.guards.beforeConversationWrite(guard));

module.exports = { loadAddon, loadWriteGuard };
