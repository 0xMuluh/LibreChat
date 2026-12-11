const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { logger } = require('@librechat/data-schemas');

/** How often running sessions are asked whether their report was rendered again. */
const SWEEP_MS = 10 * 60 * 1000;
/** Stopping waits at most this long for the copy before it stops the session anyway. */
const BEFORE_STOP_MS = 2 * 60 * 1000;

/**
 * Keeps the last rendered version of each report readable while no Reports session runs: the
 * site is copied from the report's running Roihu session, through the Roihu router, when the
 * session is stopped and every SWEEP_MS while it runs, whenever it was rendered again. Only the
 * site's web files are copied, as publishing offers them by default.
 *
 * deps: publishing (createReportPublishing), config() -> Roihu config or null, fetch
 */
function createReportSnapshots({ publishing, config, fetch }) {
  async function router(method, route, body) {
    const c = config();
    return fetch(`${c.routerUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${c.routerSecret}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Copy the report's site from the session at `route`, unless the last copy is current. */
  async function take(userId, report, route) {
    const at = `/routes/${encodeURIComponent(route)}/site?user=${encodeURIComponent(userId)}`;
    const listing = await router('GET', at);
    if (listing.status === 404) {
      return null; // not rendered yet, or the session is gone
    }
    if (!listing.ok) {
      throw new Error(`the session listed its site with HTTP ${listing.status}`);
    }
    const { files = [], rendered_at: renderedAt } = await listing.json();
    const last = await publishing.lastVersion(userId, report);
    if (last && last.renderedAt === renderedAt) {
      return last;
    }
    const web = files.filter((f) => f.kind === 'web');
    const bytes = web.reduce((n, f) => n + (Number(f.bytes) || 0), 0);
    const file = await publishing.snapshotUpload(userId, report, bytes);
    const exclude = files.filter((f) => f.kind !== 'web').map((f) => f.path);
    const archive = await router('POST', at, { exclude });
    if (!archive.ok || !archive.body) {
      throw new Error(`the session zipped its site with HTTP ${archive.status}`);
    }
    try {
      await pipeline(Readable.fromWeb(archive.body), fs.createWriteStream(file));
    } catch (error) {
      fs.rmSync(file, { force: true });
      throw error;
    }
    return publishing.saveLastVersion(userId, report, file, renderedAt);
  }

  /** The route of the user's running Roihu session for `report`, if there is one. */
  async function routeOf(userId, report) {
    const res = await router('GET', `/routes?user=${encodeURIComponent(userId)}`);
    if (!res.ok) {
      return null;
    }
    const { routes = [] } = await res.json();
    const mine = routes.find(
      (r) => r.meta?.report === report && !['attached', 'linked'].includes(r.meta?.kind),
    );
    return mine?.route ?? null;
  }

  /** Before the user stops a session: copy its site, waiting at most BEFORE_STOP_MS. */
  async function beforeStop(userId, report) {
    if (!config() || !report) {
      return;
    }
    let timer;
    const copy = (async () => {
      const route = await routeOf(userId, report);
      if (route) {
        await take(userId, report, route);
      }
    })();
    // A copy that fails after the wait has ended is dropped.
    copy.catch(() => {});
    try {
      await Promise.race([
        copy,
        new Promise((resolve) => {
          timer = setTimeout(resolve, BEFORE_STOP_MS);
        }),
      ]);
    } catch (error) {
      logger.warn(
        `[reports] last version of ${report} not saved before stopping: ${error.message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  let sweeping = false;

  /** Every running report session whose site changed since its last copy. */
  async function sweep() {
    if (sweeping || !config()) {
      return;
    }
    sweeping = true;
    try {
      const res = await router('GET', '/report-routes');
      if (!res.ok) {
        return;
      }
      const { routes = [] } = await res.json();
      for (const r of routes) {
        try {
          await take(r.user, r.report, r.route);
        } catch (error) {
          logger.warn(`[reports] last version of ${r.report} not saved: ${error.message}`);
        }
      }
    } catch (error) {
      logger.warn(`[reports] last-version sweep failed: ${error.message}`);
    } finally {
      sweeping = false;
    }
  }

  return { take, beforeStop, sweep };
}

module.exports = { createReportSnapshots, SWEEP_MS };
