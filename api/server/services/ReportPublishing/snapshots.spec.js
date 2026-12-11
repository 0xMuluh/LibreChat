const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReportSnapshots } = require('./snapshots');

const USER = 'u1';
const REPORT = '64b0000000000000000000aa';
const LISTING = {
  files: [
    { path: 'index.html', bytes: 10, kind: 'web' },
    { path: 'site_libs/q.js', bytes: 5, kind: 'web' },
    { path: 'table.csv', bytes: 99, kind: 'data' },
  ],
  rendered_at: 1700,
};

function json(body, status = 200) {
  return { ok: status < 300, status, json: async () => body };
}

function zip() {
  return { ok: true, status: 200, body: new Blob(['PK zip']).stream() };
}

describe('report last versions', () => {
  let dir;
  let calls;
  let publishing;
  let saved;

  /** A router that answers like roihu_router.py for one running session of the report. */
  function routerFetch({ listing = json(LISTING) } = {}) {
    return jest.fn(async (url, init) => {
      const { pathname, search } = new URL(url);
      calls.push({ method: init.method, path: pathname + search, body: init.body });
      if (pathname === '/routes') {
        return json({ routes: [{ route: 'j1', meta: { report: REPORT, jobId: '7' } }] });
      }
      if (pathname === '/report-routes') {
        return json({ routes: [{ route: 'j1', user: USER, report: REPORT }] });
      }
      if (pathname === '/routes/j1/site') {
        return init.method === 'GET' ? listing : zip();
      }
      return json({}, 404);
    });
  }

  function snapshots(fetch, config = { routerUrl: 'http://router', routerSecret: 's' }) {
    return createReportSnapshots({ publishing, config: () => config, fetch });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-last-'));
    calls = [];
    saved = null;
    publishing = {
      lastVersion: jest.fn(async () => saved),
      snapshotUpload: jest.fn(async () => path.join(dir, 'upload.zip')),
      saveLastVersion: jest.fn(async (user, report, file, renderedAt) => {
        saved = { url: '/r/last--x/', renderedAt, content: fs.readFileSync(file, 'utf8') };
        return saved;
      }),
    };
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('copies the web files of a rendered site, and nothing while it is not rendered again', async () => {
    const fetch = routerFetch();
    await snapshots(fetch).take(USER, REPORT, 'j1');
    expect(publishing.snapshotUpload).toHaveBeenCalledWith(USER, REPORT, 15);
    expect(saved).toMatchObject({ renderedAt: 1700, content: 'PK zip' });
    const archive = calls.find((c) => c.method === 'POST');
    expect(archive.path).toBe('/routes/j1/site?user=u1');
    expect(JSON.parse(archive.body)).toEqual({ exclude: ['table.csv'] });

    calls = [];
    await snapshots(fetch).take(USER, REPORT, 'j1');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('leaves a report that was never rendered alone', async () => {
    const fetch = routerFetch({ listing: json({ detail: 'Render the report first' }, 404) });
    expect(await snapshots(fetch).take(USER, REPORT, 'j1')).toBeNull();
    expect(publishing.saveLastVersion).not.toHaveBeenCalled();
  });

  it('copies the site of the session being stopped, and every running one in a sweep', async () => {
    const fetch = routerFetch();
    await snapshots(fetch).beforeStop(USER, REPORT);
    expect(calls[0].path).toBe('/routes?user=u1');
    expect(saved).toMatchObject({ renderedAt: 1700 });

    saved = null;
    calls = [];
    await snapshots(fetch).sweep();
    expect(calls[0].path).toBe('/report-routes');
    expect(saved).toMatchObject({ renderedAt: 1700 });
  });

  it('stops anyway when the copy fails, and does nothing without Roihu', async () => {
    const failing = jest.fn(async () => {
      throw new Error('router down');
    });
    await expect(snapshots(failing).beforeStop(USER, REPORT)).resolves.toBeUndefined();
    const off = jest.fn();
    await snapshots(off, null).beforeStop(USER, REPORT);
    await snapshots(off, null).sweep();
    expect(off).not.toHaveBeenCalled();
  });
});
