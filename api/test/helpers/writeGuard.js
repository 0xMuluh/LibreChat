const express = require('express');
const { loadAddons } = require('@librechat/api');

/** Loads a stand-in add-on whose write guard is `guard`, as the server loads a real one. */
async function loadWriteGuard(guard) {
  process.env.OMICSBASE_ADDONS = 'stand-in';
  try {
    await loadAddons({
      app: express(),
      recordAuditEntry: async () => undefined,
      requireJwtAuth: (_req, _res, next) => next(),
      load: () => ({ register: (ctx) => ctx.guards.beforeConversationWrite(guard) }),
    });
  } finally {
    delete process.env.OMICSBASE_ADDONS;
  }
}

module.exports = { loadWriteGuard };
