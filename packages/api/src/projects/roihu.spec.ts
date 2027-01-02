import type { PairingView, RoihuConfig, RoihuDeps, RoihuHandlers } from './roihu';
import {
  createRoihuClient,
  createRoihuHandlers,
  roihuConfig,
  validateLaunch,
  UserFacingError,
} from './roihu';

const config: RoihuConfig = {
  routerUrl: 'http://router',
  routerSecret: 'router-secret',
  firecrestUrl: 'https://fc/v1',
  system: 'cpu',
  image: 'ghcr.io/0xmuluh/omicsbase-reports',
  imageTag: 'v1.41.0-roihu1',
  relayUrl: 'https://relay',
  relayFingerprint: 'fp',
  scriptsDir: '/scripts',
  appUrl: 'https://omicsbase.example',
  reportsUrl: 'https://reports.example',
  addonsDisabled: '',
  launcherUrl: '',
  launcherSecret: '',
};

/** A server install that starts session containers itself. */
const containers: RoihuConfig = {
  ...config,
  relayUrl: '',
  relayFingerprint: '',
  launcherUrl: 'http://launcher',
  launcherSecret: 'launcher-secret',
};

const goodInput = { project: 'project_2010578', cores: 2, memory: 8, hours: 4, token: 'tok' };

/** Two reports (OmicsBase project ids). */
const R1 = 'a'.repeat(24);
const R2 = 'b'.repeat(24);

/** The one-time code of a relay pairing; a local install's pairing has none. */
function pairingCode(pairing: PairingView): string {
  if (pairing.code === undefined) {
    throw new Error('the pairing has no code');
  }
  return pairing.code;
}

/** In-memory stand-ins for the router's private interface and FirecREST. */
function fakeWorld(
  opts: {
    imageExists?: boolean;
    /** The image files already on Roihu, when only these exist. */
    sifs?: string[];
    groups?: string[];
    failJobSubmit?: boolean;
    config?: RoihuConfig;
    /** Whether a linked machine answers at once. */
    linkConnected?: boolean;
    /** Whether every session container of the server is in use. */
    full?: boolean;
    /** Whether the user has as many session containers as allowed. */
    userFull?: boolean;
    /** Reports that are not the user's own. */
    foreign?: string[];
    /** What Roihu answers to the cancellation of a job. */
    cancelStatus?: number;
  } = {},
) {
  const routes: Record<
    string,
    { user: string; expires: number | null; meta: Record<string, unknown>; connected: boolean }
  > = {};
  const pairings: Record<string, string> = {};
  const jobs: Record<
    string,
    {
      state: string;
      reason?: string;
      start?: number | string | null;
      end?: number;
      body: Record<string, unknown>;
    }
  > = {};
  const calls: string[] = [];
  let nextJob = 100;
  let tokenValid = true;

  const reply = (status: number, data?: unknown) =>
    ({ status, text: async () => (data === undefined ? '' : JSON.stringify(data)) }) as Response;

  const fetchFake = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    const u = new URL(url);
    calls.push(`${method} ${u.pathname}`);
    if (u.host === 'router') {
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer router-secret');
      const parts = u.pathname.split('/').filter(Boolean);
      if (method === 'GET' && parts.length === 1) {
        const user = u.searchParams.get('user');
        const mine = Object.entries(routes)
          .filter(([, r]) => r.user === user)
          .map(([route, r]) => ({
            route,
            expires: r.expires,
            meta: r.meta,
            connected: r.connected,
          }));
        return reply(200, { routes: mine });
      }
      if (method === 'POST' && parts.join('/') === 'routes') {
        if (
          body.meta.report &&
          Object.values(routes).some(
            (r) => r.user === body.user && r.meta.report === body.meta.report,
          )
        ) {
          return reply(409, { error: 'this report already has a session' });
        }
        const id = `r${Object.keys(routes).length + 1}`;
        routes[id] = { user: body.user, expires: 2e9, meta: body.meta, connected: false };
        return reply(201, {
          route: id,
          expires: 2e9,
          relay_remote: 'R:127.0.0.1:18100',
          relay_auth: `job-${id}:pw`,
          session_key: 'sk',
        });
      }
      if (method === 'POST' && parts.join('/') === 'links') {
        if (!String(body.pairing).startsWith('omicsbase-machine:')) {
          return reply(400, { error: 'not a pairing string' });
        }
        if (
          Object.values(routes).some(
            (r) => r.user === body.user && (r.meta.kind === 'attached' || r.meta.kind === 'linked'),
          )
        ) {
          return reply(409);
        }
        const id = `r${Object.keys(routes).length + 1}`;
        routes[id] = {
          user: body.user,
          expires: null,
          meta: { kind: 'linked', name: 'lab.example.org' },
          connected: opts.linkConnected ?? true,
        };
        return reply(201, { route: id, expires: null });
      }
      if (method === 'POST' && parts.join('/') === 'pairings') {
        const code = `CODE${Object.keys(pairings).length + 1}`;
        pairings[code] = body.user;
        return reply(201, { code, expires: 2e9 });
      }
      if (method === 'POST' && parts.join('/') === 'pairings/claim') {
        const user = pairings[body.code];
        delete pairings[body.code];
        if (!user) {
          return reply(404);
        }
        if (
          Object.values(routes).some(
            (r) => r.user === user && (r.meta.kind === 'attached' || r.meta.kind === 'linked'),
          )
        ) {
          return reply(409);
        }
        const id = `r${Object.keys(routes).length + 1}`;
        routes[id] = {
          user,
          expires: null,
          meta: { kind: 'attached', name: body.name },
          connected: false,
        };
        return reply(201, {
          route: id,
          expires: null,
          relay_remote: 'R:127.0.0.1:18101',
          relay_auth: `job-${id}:pw`,
          session_key: 'attached-key',
          user,
        });
      }
      if (method === 'PUT' && parts[2] === 'meta') {
        routes[parts[1]].meta = body.meta;
        return reply(204);
      }
      if (method === 'PUT' && parts[2] === 'expires') {
        routes[parts[1]].expires = body.expires;
        return reply(204);
      }
      if (method === 'POST' && parts[2] === 'link') {
        return reply(200, { url: 'https://relay/roihu/open?c=once' });
      }
      if (method === 'DELETE') {
        delete routes[parts[1]];
        return reply(204);
      }
    }
    // The launcher of session containers (reports_launcher.py), which makes each one's route.
    if (u.host === 'launcher') {
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        'Bearer launcher-secret',
      );
      const parts = u.pathname.split('/').filter(Boolean);
      if (method === 'POST' && parts.join('/') === 'sessions') {
        if (opts.userFull) {
          return reply(429, { error: 'you have 3 Reports sessions open', code: 'user_full' });
        }
        if (opts.full) {
          return reply(503, {
            error: 'all 10 Reports sessions of this server are in use',
            code: 'full',
          });
        }
        if (
          Object.values(routes).some((r) => r.user === body.user && r.meta.report === body.report)
        ) {
          return reply(409, { error: 'this report already has a session' });
        }
        const id = `r${Object.keys(routes).length + 1}`;
        routes[id] = {
          user: body.user,
          expires: null,
          meta: {
            kind: 'container',
            report: body.report,
            host: `omicsbase-session-${id}`,
            startedAt: 1,
          },
          connected: false,
        };
        return reply(201, { route: id, report: body.report });
      }
      if (method === 'DELETE' && parts[0] === 'sessions') {
        const r = routes[parts[1]];
        if (!r || r.user !== u.searchParams.get('user')) {
          return reply(404);
        }
        delete routes[parts[1]];
        return reply(204);
      }
      return reply(404);
    }
    if (!tokenValid) {
      return reply(401, { message: 'invalid token' });
    }
    const p = u.pathname.replace('/v1', '');
    if (p === '/status/cpu/userinfo') {
      return reply(200, {
        user: { name: 'muluhger' },
        groups: (opts.groups ?? ['muluhger', 'project_2010578']).map((name) => ({ name })),
      });
    }
    if (p === '/filesystem/cpu/ops/mkdir') {
      return reply(201, {});
    }
    if (p === '/filesystem/cpu/ops/chmod') {
      return reply(200, {});
    }
    if (p === '/filesystem/cpu/ops/stat') {
      return opts.imageExists || opts.sifs?.includes(u.searchParams.get('path') ?? '')
        ? reply(200, { output: {} })
        : reply(404, { message: 'no such file' });
    }
    if (p === '/compute/cpu/jobs' && method === 'POST') {
      const isPrep = body.job.name === 'omicsbase-reports-prepare';
      if (opts.failJobSubmit && !isPrep) {
        return reply(400, { message: 'bad' });
      }
      const id = String(nextJob++);
      jobs[id] = { state: 'PENDING', body: body.job };
      return reply(201, { jobId: id });
    }
    const jobMatch = p.match(/^\/compute\/cpu\/jobs\/(\d+)$/);
    if (jobMatch && method === 'GET') {
      return reply(200, {
        jobs: [
          {
            jobId: jobMatch[1],
            status: { state: jobs[jobMatch[1]].state, stateReason: jobs[jobMatch[1]].reason },
            time: {
              start: jobs[jobMatch[1]].start === undefined ? 0 : jobs[jobMatch[1]].start,
              end: jobs[jobMatch[1]].end ?? 0,
            },
          },
        ],
      });
    }
    if (jobMatch && method === 'DELETE') {
      if (opts.cancelStatus) {
        return reply(opts.cancelStatus, { message: 'not cancelled' });
      }
      jobs[jobMatch[1]].state = 'CANCELLED';
      return reply(204);
    }
    return reply(404);
  }) as unknown as typeof fetch;

  const foreign = new Set(opts.foreign ?? []);
  const onEvent = jest.fn();
  const deps: RoihuDeps = {
    config: () => opts.config ?? config,
    fetch: fetchFake,
    encrypt: async (v) => `enc(${v})`,
    decrypt: async (v) => v.replace(/^enc\((.*)\)$/, '$1'),
    readScript: (_dir, name) => `#!/bin/bash\n# ${name}\necho run\n`,
    getChatProject: async (_user, report) => (foreign.has(report) ? null : { _id: report }),
    onEvent,
  };
  return {
    client: createRoihuClient(deps),
    deps,
    onEvent,
    routes,
    jobs,
    calls,
    fetch: fetchFake,
    expireToken: () => {
      tokenValid = false;
    },
  };
}

describe('validateLaunch', () => {
  it('accepts the form defaults', () => {
    expect(validateLaunch(goodInput).input).toEqual(goodInput);
  });

  it('reports each invalid field', () => {
    const { errors } = validateLaunch({
      project: 'proj',
      cores: 33,
      memory: 1.5,
      hours: 0,
      token: ' ',
    });
    expect(Object.keys(errors ?? {}).sort()).toEqual([
      'cores',
      'hours',
      'memory',
      'project',
      'token',
    ]);
  });
});

describe('createRoihuClient', () => {
  it('first launch in a project prepares the image, then queues the session after it', async () => {
    const w = fakeWorld();
    const view = await w.client.launch('u1', R1, goodInput);
    expect(view.state).toBe('preparing');

    const [prep, session] = Object.values(w.jobs);
    expect(prep.body).toMatchObject({
      name: 'omicsbase-reports-prepare',
      account: 'project_2010578',
      memoryPerNode: 65536,
      env: {
        REPORTS_IMAGES: '/scratch/project_2010578/omicsbase-reports/images',
        OMICSBASE_REPORTS_IMAGE: 'ghcr.io/0xmuluh/omicsbase-reports',
      },
    });
    expect(session.body).toMatchObject({
      partition: 'interactive',
      cpusPerTask: 2,
      memoryPerNode: 8192,
      timeLimit: 240,
      workingDirectory: '/scratch/project_2010578/omicsbase-reports/users/muluhger',
      env: { SESSION_KEY: 'sk', RELAY_AUTH: 'job-r1:pw', RELAY_REMOTE: 'R:127.0.0.1:18100' },
    });
    expect(session.body.script).toContain('#SBATCH --dependency=afterok:100\n');

    const meta = w.routes.r1.meta;
    expect(meta).toMatchObject({ jobId: '101', prepJobId: '100', token: 'enc(tok)' });
    expect(JSON.stringify(meta)).not.toContain('"tok"');
  });

  it('skips preparation when the project already has the image', async () => {
    const w = fakeWorld({ imageExists: true });
    expect((await w.client.launch('u1', R1, goodInput)).state).toBe('queued');
    expect(Object.values(w.jobs)).toHaveLength(1);
    expect(Object.values(w.jobs)[0].body.script).not.toContain('--dependency');
  });

  it('refuses a project the CSC account is not a member of, before creating anything', async () => {
    const w = fakeWorld({ groups: ['muluhger', 'project_1111111'] });
    await expect(w.client.launch('u1', R1, goodInput)).rejects.toMatchObject({ status: 403 });
    expect(w.routes).toEqual({});
    expect(w.jobs).toEqual({});
  });

  it('undoes everything when Roihu rejects the session job', async () => {
    const w = fakeWorld({ failJobSubmit: true });
    await expect(w.client.launch('u1', R1, goodInput)).rejects.toBeInstanceOf(UserFacingError);
    expect(w.routes).toEqual({});
    expect(w.jobs['100'].state).toBe('CANCELLED');
  });

  it('allows one session per report, and several reports at once', async () => {
    const w = fakeWorld({ imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    await expect(w.client.launch('u1', R1, goodInput)).rejects.toMatchObject({ status: 409 });
    expect((await w.client.launch('u1', R2, goodInput)).state).toBe('queued');
    expect(w.jobs['101'].body.env).toMatchObject({ REPORTS_REPORT: R2 });
    const { sessions } = { sessions: await w.client.list('u1') };
    expect(sessions.map((v) => v.report).sort()).toEqual([R1, R2]);
    expect((await w.client.view('u1', R2)).report).toBe(R2);
    expect((await w.client.stop('u1', R1)).report).toBe(R1);
    expect((await w.client.list('u1')).map((v) => v.report)).toEqual([R2]);
  });

  it('two launches of one report at once submit one job', async () => {
    const w = fakeWorld({ imageExists: true });
    const results = await Promise.allSettled([
      w.client.launch('u1', R1, goodInput),
      w.client.launch('u1', R1, goodInput),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { status: 409, message: 'This report already has a Reports session.' },
    });
    expect(Object.keys(w.jobs)).toHaveLength(1);
    expect(Object.keys(w.routes)).toHaveLength(1);
  });

  it('a session from before per-report sessions serves every report until it is stopped', async () => {
    const w = fakeWorld({ imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    delete w.routes.r1.meta.report;
    expect((await w.client.view('u1', R2)).state).toBe('queued');
    await expect(w.client.launch('u1', R2, goodInput)).rejects.toMatchObject({ status: 409 });
    await w.client.stop('u1', R2);
    expect((await w.client.launch('u1', R2, goodInput)).report).toBe(R2);
  });

  it('reports each state of a session', async () => {
    const w = fakeWorld();
    await w.client.launch('u1', R1, goodInput);
    expect((await w.client.view('u1', R1)).state).toBe('preparing');

    w.jobs['100'].state = 'COMPLETED';
    expect((await w.client.view('u1', R1)).state).toBe('queued');

    w.jobs['101'].state = 'RUNNING';
    expect((await w.client.view('u1', R1)).state).toBe('starting');

    w.routes.r1.connected = true;
    w.jobs['101'].end = 1795000000;
    expect(await w.client.view('u1', R1)).toEqual({
      report: R1,
      state: 'running',
      project: 'project_2010578',
      cores: 2,
      memory: 8,
      hours: 4,
      endsAt: 1795000000,
      launchedAt: expect.any(Number),
    });

    w.jobs['101'].state = 'TIMEOUT';
    expect(await w.client.view('u1', R1)).toMatchObject({
      state: 'ended',
      message: 'Your session reached its time limit of 4 hours.',
    });
    expect(w.routes).toEqual({});
    expect((await w.client.view('u1', R1)).state).toBe('none');
  });

  it('a queued session says why it waits, since when and the expected start', async () => {
    const w = fakeWorld({ imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    const launchedAt = w.routes.r1.meta.launchedAt;
    expect(await w.client.view('u1', R1)).toEqual({
      report: R1,
      state: 'queued',
      project: 'project_2010578',
      cores: 2,
      memory: 8,
      hours: 4,
      launchedAt,
      queuedAt: launchedAt,
    });

    w.jobs['100'].reason = 'Priority';
    w.jobs['100'].start = 1795000600;
    expect(await w.client.view('u1', R1)).toMatchObject({
      state: 'queued',
      queuedAt: launchedAt,
      pendingReason: 'Priority',
      expectedStart: 1795000600,
    });
  });

  it.each([[0], [null], ['Unknown'], ['']])(
    'gives no expected start when Slurm has no estimate (%p)',
    async (start) => {
      const w = fakeWorld({ imageExists: true });
      await w.client.launch('u1', R1, goodInput);
      w.jobs['100'].start = start;
      w.jobs['100'].reason = 'None';
      const view = await w.client.view('u1', R1);
      expect(view.state).toBe('queued');
      expect(view.expectedStart).toBeUndefined();
      expect(view.pendingReason).toBeUndefined();
    },
  );

  it('after preparation, the wait for a node counts from the end of preparation', async () => {
    const w = fakeWorld();
    await w.client.launch('u1', R1, goodInput);
    w.jobs['100'].state = 'COMPLETED';
    w.jobs['100'].end = 1795000300;
    w.jobs['101'].reason = 'Dependency';
    expect(await w.client.view('u1', R1)).toMatchObject({
      state: 'queued',
      queuedAt: 1795000300,
      pendingReason: 'Dependency',
    });
  });

  it('a failed preparation cancels the waiting session job and frees the launch form', async () => {
    const w = fakeWorld();
    await w.client.launch('u1', R1, goodInput);
    w.jobs['100'].state = 'FAILED';
    expect(await w.client.view('u1', R1)).toEqual({
      report: R1,
      state: 'ended',
      message: 'Preparing the Reports image failed. Launch again to retry.',
    });
    expect(w.jobs['101'].state).toBe('CANCELLED');
    expect(w.routes).toEqual({});
    expect((await w.client.launch('u1', R1, goodInput)).state).toBe('preparing');
  });

  it('the route lasts from the job start for its hours, however long it queued', async () => {
    const w = fakeWorld({ imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    w.jobs['100'].state = 'RUNNING';
    w.jobs['100'].start = 1795000000;
    await w.client.view('u1', R1);
    expect(w.routes.r1.expires).toBe(1795000000 + 4 * 3600 + 15 * 60);
    const puts = w.calls.filter((c) => c === 'PUT /routes/r1/expires');
    await w.client.view('u1', R1);
    expect(w.calls.filter((c) => c === 'PUT /routes/r1/expires')).toEqual(puts);
  });

  it("shows the token's expiry when the token is a JWT", async () => {
    const w = fakeWorld({ imageExists: true });
    const payload = Buffer.from(JSON.stringify({ exp: 1795086400 })).toString('base64url');
    await w.client.launch('u1', R1, { ...goodInput, token: `h.${payload}.s` });
    expect(await w.client.view('u1', R1)).toMatchObject({ tokenExpires: 1795086400 });
  });

  it('keeps a running session usable after the token expires, and says so', async () => {
    const w = fakeWorld({ imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    w.routes.r1.connected = true;
    w.expireToken();
    const view = await w.client.view('u1', R1);
    expect(view.state).toBe('running');
    expect(view.message).toMatch(/expired/);
  });

  it('stop cancels the jobs and removes the route', async () => {
    const w = fakeWorld();
    await w.client.launch('u1', R1, goodInput);
    expect((await w.client.stop('u1', R1)).state).toBe('ended');
    expect(w.jobs['100'].state).toBe('CANCELLED');
    expect(w.jobs['101'].state).toBe('CANCELLED');
    expect(w.routes).toEqual({});
  });

  it('open gives a one-time link only to the session owner', async () => {
    const w = fakeWorld({ imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    expect(await w.client.openLink('u1', R1)).toBe('https://relay/roihu/open?c=once');
    await expect(w.client.openLink('u2', R1)).rejects.toMatchObject({ status: 404 });
  });

  it('a pairing code attaches one machine, which shows by name until it is disconnected', async () => {
    const w = fakeWorld();
    const pairing = await w.client.pair('u1');
    const code = pairingCode(pairing);
    expect(pairing.command).toBe(
      'docker run -d --restart unless-stopped --name omicsbase-reports ' +
        '-v omicsbase-reports:/home/openhands -v omicsbase-projects:/projects ' +
        '-e OH_ALLOWED_HOSTS=omicsbase.example,reports.example ' +
        'ghcr.io/0xmuluh/omicsbase-reports:v1.41.0-roihu1 ' +
        `https://omicsbase.example --pair ${code} --name "$(hostname)"`,
    );
    expect(pairing.image).toBe('ghcr.io/0xmuluh/omicsbase-reports:v1.41.0-roihu1');
    expect(pairing.expires).toBe(2e9);
    expect(pairing.now).toBeCloseTo(Date.now() / 1000, -1);
    expect(await w.client.claim(code, 'lab-pc')).toEqual({
      relayUrl: 'https://relay',
      relayFingerprint: 'fp',
      relayRemote: 'R:127.0.0.1:18101',
      relayAuth: 'job-r1:pw',
      sessionKey: 'attached-key',
    });
    await expect(w.client.claim(code, 'lab-pc')).rejects.toMatchObject({ status: 404 });
    expect(await w.client.view('u1', R1)).toEqual({ state: 'offline', machine: 'lab-pc' });
    w.routes.r1.connected = true;
    expect(await w.client.view('u1', R1)).toEqual({ state: 'running', machine: 'lab-pc' });
    expect(await w.client.openLink('u1', R1)).toBe('https://relay/roihu/open?c=once');
    expect((await w.client.stop('u1', R1)).state).toBe('ended');
    expect(w.routes).toEqual({});
    expect(w.calls.some((call) => call.includes('/compute/'))).toBe(false);
  });

  it("a report's own Roihu session comes before the user's machine, which serves the rest", async () => {
    const w = fakeWorld({ imageExists: true });
    const pairing = await w.client.pair('u1');
    await w.client.claim(pairingCode(pairing), 'pc');
    await expect(w.client.pair('u1')).rejects.toMatchObject({ status: 409 });
    await w.client.launch('u1', R1, goodInput);
    expect((await w.client.view('u1', R1)).report).toBe(R1);
    expect((await w.client.view('u1', R2)).machine).toBe('pc');
  });

  it('with a relay, a pasted pairing string is refused without reaching the router', async () => {
    const w = fakeWorld();
    await expect(w.client.link('u1', 'omicsbase-machine:abc')).rejects.toMatchObject({
      status: 404,
    });
    expect(w.calls.some((call) => call.includes('/links'))).toBe(false);
  });

  it('a local install links the machine whose pairing string the user pasted', async () => {
    const local = roihuConfig({
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
    });
    const w = fakeWorld({ config: local! });
    await expect(w.client.link('u1', 'hello')).rejects.toMatchObject({ status: 400 });
    expect(await w.client.link('u1', 'omicsbase-machine:abc')).toEqual({
      state: 'running',
      machine: 'lab.example.org',
    });
    await expect(w.client.link('u1', 'omicsbase-machine:abc')).rejects.toMatchObject({
      status: 409,
    });
    const stopped = await w.client.stop('u1', R1);
    expect(stopped.state).toBe('ended');
    expect(stopped.message).toContain('Disconnected from lab.example.org');
    expect(w.routes).toEqual({});
  });

  it('a newly linked machine is connecting for a minute, then cannot be reached', async () => {
    const local = roihuConfig({
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
    });
    const w = fakeWorld({ config: local!, linkConnected: false });
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000_000);
    try {
      const linking = { state: 'linking', machine: 'lab.example.org' };
      expect(await w.client.link('u1', 'omicsbase-machine:abc')).toEqual(linking);
      now.mockReturnValue(1_000_059_000);
      expect(await w.client.view('u1', R1)).toEqual(linking);
      now.mockReturnValue(1_000_061_000);
      expect(await w.client.view('u1', R1)).toEqual({
        state: 'offline',
        machine: 'lab.example.org',
        message:
          'OmicsBase cannot reach lab.example.org on port 8443. Check that this computer can reach it, or Disconnect.',
      });
      // Once it has answered, a later break is a machine that stopped, as before.
      w.routes.r1.connected = true;
      expect(await w.client.view('u1', R1)).toEqual({
        state: 'running',
        machine: 'lab.example.org',
      });
      expect(w.routes.r1.meta).toEqual({ kind: 'linked', name: 'lab.example.org' });
      w.routes.r1.connected = false;
      expect(await w.client.view('u1', R1)).toEqual({
        state: 'offline',
        machine: 'lab.example.org',
      });
    } finally {
      now.mockRestore();
    }
  });

  it('a local install has no Roihu launch or relay pairing', async () => {
    const local = roihuConfig({
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
    });
    expect(roihuConfig({ ROIHU_IMAGE_TAG: 'x' })).toBeNull();
    const w = fakeWorld({ config: local! });
    await expect(w.client.launch('u1', R1, goodInput)).rejects.toMatchObject({ status: 503 });
    await expect(w.client.pair('u1')).rejects.toMatchObject({ status: 503 });
    expect(w.calls.every((call) => call === 'GET /routes')).toBe(true);
  });

  it('a local install gives the command that makes a machine print its pairing string', async () => {
    const local = roihuConfig({
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
      ROIHU_IMAGE_TAG: 'v1.41.0-roihu4',
    });
    const w = fakeWorld({ config: local! });
    expect(await w.client.pair('u1')).toEqual({
      command:
        'docker run -d --restart unless-stopped --name omicsbase-reports -p 8443:8443 ' +
        '-v omicsbase-reports:/home/openhands -v omicsbase-projects:/projects ' +
        'ghcr.io/0xmuluh/omicsbase-reports:v1.41.0-roihu4 ' +
        'serve --address <name or IP of that computer>',
    });
  });

  it.each([
    ['https://omicsbase.example.org:8443', 'omicsbase.example.org'],
    ['https://reports.example.org', 'omicsbase.example.org,reports.example.org'],
  ])('tells a machine the names browsers use, with Reports at %s', async (reportsUrl, names) => {
    const local = roihuConfig({
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
      ROIHU_IMAGE_TAG: 'v1',
      DOMAIN_CLIENT: 'https://omicsbase.example.org',
      OMICSBASE_OPENHANDS_PUBLIC_URL: reportsUrl,
    });
    const { command } = await fakeWorld({ config: local! }).client.pair('u1');
    expect(command).toContain(
      ` -e OH_ALLOWED_HOSTS=${names} ghcr.io/0xmuluh/omicsbase-reports:v1 serve `,
    );
  });

  it('pairs machines with the Reports image OMICSBASE_REPORTS_IMAGE names', async () => {
    const local = roihuConfig({
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
      ROIHU_IMAGE_TAG: '2026.12.13',
      OMICSBASE_REPORTS_IMAGE: 'registry.example.org/enterprise/reports',
    });
    expect(local?.image).toBe('registry.example.org/enterprise/reports');
    expect((await fakeWorld({ config: local! }).client.pair('u1')).command).toContain(
      ' registry.example.org/enterprise/reports:2026.12.13 serve ',
    );
    const image = 'registry.example.org/enterprise/reports';
    const w = fakeWorld({ config: { ...config, image } });
    expect((await w.client.pair('u1')).image).toBe(
      'registry.example.org/enterprise/reports:v1.41.0-roihu1',
    );
  });

  it('passes OMICSBASE_ADDONS_DISABLED on to the Reports job', async () => {
    const env = {
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
      OMICSBASE_ADDONS_DISABLED: '1',
    };
    expect(roihuConfig(env)?.addonsDisabled).toBe('1');
    const w = fakeWorld({ config: { ...config, addonsDisabled: '1' }, imageExists: true });
    await w.client.launch('u1', R1, goodInput);
    const [session] = Object.values(w.jobs);
    expect(session.body.env).toMatchObject({ OMICSBASE_ADDONS_DISABLED: '1' });
  });

  it('has the Roihu prepare job pull the Reports image OMICSBASE_REPORTS_IMAGE names', async () => {
    const image = 'registry.example.org/enterprise/reports';
    const images = '/scratch/project_2010578/omicsbase-reports/images';
    const own = `${images}/registry.example.org_enterprise_reports`;
    const w = fakeWorld({
      config: { ...config, image },
      sifs: [`${images}/omicsbase-reports_v1.41.0-roihu1.sif`],
    });
    expect((await w.client.launch('u1', R1, goodInput)).state).toBe('preparing');
    const [prep, session] = Object.values(w.jobs);
    expect(prep.body).toMatchObject({
      name: 'omicsbase-reports-prepare',
      env: { REPORTS_TAG: 'v1.41.0-roihu1', REPORTS_IMAGES: own, OMICSBASE_REPORTS_IMAGE: image },
    });
    expect(session.body.env).toMatchObject({
      REPORTS_IMAGE: `${own}/omicsbase-reports_v1.41.0-roihu1.sif`,
    });
  });
});

describe('session containers on a server install', () => {
  it('has a launcher only in containers mode, so the mode and the launcher agree', () => {
    const env = {
      ROIHU_ROUTER_URL: 'http://router',
      ROIHU_ROUTER_SECRET: 'router-secret',
      OMICSBASE_REPORTS_MODE: 'containers',
      OMICSBASE_REPORTS_LAUNCHER_URL: 'http://launcher.example:18097/',
      OMICSBASE_REPORTS_LAUNCHER_SECRET: 'launcher-secret',
    };
    expect(roihuConfig(env)).toMatchObject({
      launcherUrl: 'http://launcher.example:18097',
      launcherSecret: 'launcher-secret',
    });
    const fallback = roihuConfig({ ...env, OMICSBASE_REPORTS_LAUNCHER_URL: '' });
    expect(fallback?.launcherUrl).toBe('http://reports-launcher:18097');
    for (const mode of ['local', 'roihu', '']) {
      const other = roihuConfig({ ...env, OMICSBASE_REPORTS_MODE: mode });
      expect(other).toMatchObject({ launcherUrl: '', launcherSecret: '' });
    }
  });

  it('starts sessions only for reports the user owns', async () => {
    const w = fakeWorld({ config: containers, foreign: [R2] });
    await expect(w.client.start('u1', R2)).rejects.toMatchObject({ status: 404 });
    expect(w.calls).toEqual([]);
  });

  it('says when the user has as many sessions as allowed', async () => {
    const w = fakeWorld({ config: containers, userFull: true });
    await expect(w.client.start('u1', R1)).rejects.toMatchObject({
      status: 429,
      message:
        'You have as many Reports sessions open as this server allows. Stop one to start another.',
    });
  });

  it('starts a container per report, lists them all, and stops them by the launcher', async () => {
    const w = fakeWorld({ config: containers });
    expect(await w.client.start('u1', R1)).toMatchObject({ report: R1, state: 'starting' });
    expect(await w.client.view('u1', R1)).toEqual({ report: R1, launchedAt: 1, state: 'starting' });
    w.routes.r1.connected = true;
    expect((await w.client.view('u1', R1)).state).toBe('running');
    expect((await w.client.view('u1', R2)).state).toBe('none');
    await w.client.start('u1', R2);
    expect((await w.client.list('u1')).map((s) => s.report)).toEqual([R1, R2]);
    expect(await w.client.view('u2', R1)).toEqual({ state: 'none' });
    expect(await w.client.openLink('u1', R1)).toBe('https://relay/roihu/open?c=once');
    expect(await w.client.stop('u1', R1)).toMatchObject({ report: R1, state: 'ended' });
    expect(Object.keys(w.routes)).toEqual(['r2']);
    expect(w.calls).toContain('DELETE /sessions/r1');
    const roihu = w.calls.filter((call) => call.includes('/compute/') || call.includes('/status/'));
    expect(roihu).toEqual([]);
  });

  it('refuses a second session of a report, and says when the server is full', async () => {
    const w = fakeWorld({ config: containers });
    await w.client.start('u1', R1);
    await expect(w.client.start('u1', R1)).rejects.toMatchObject({ status: 409 });
    const full = fakeWorld({ config: containers, full: true });
    await expect(full.client.start('u1', R1)).rejects.toMatchObject({
      status: 503,
      message:
        'All Reports sessions of this server are in use. Stop one of yours, or try again later.',
    });
  });

  it('needs a launcher to start one', async () => {
    const w = fakeWorld({ config: { ...containers, launcherUrl: '' } });
    await expect(w.client.start('u1', R1)).rejects.toBeInstanceOf(UserFacingError);
    expect(w.calls).toEqual([]);
  });

  it('a launch with a launcher starts a container without the Roihu form', async () => {
    const w = fakeWorld({ config: containers });
    const handlers = createRoihuHandlers({
      config: () => containers,
      fetch: w.fetch,
      getChatProject: async () => ({}),
    });
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      setHeader: () => undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
    };
    const req = { user: { id: 'u1' }, query: {}, body: { report: R1 } };
    await handlers.launchSession(req as never, res as never);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ report: R1, state: 'starting' });
    expect(w.calls).toEqual(['POST /sessions']);
  });
});

describe('the events of report sessions', () => {
  const launch = { ...goodInput, report: R1 };
  const local = { config: { ...config, relayUrl: '' } };

  function open(opts: Parameters<typeof fakeWorld>[0]) {
    const w = fakeWorld(opts);
    const handlers = createRoihuHandlers(w.deps);
    /** Sends one request of a user and gives the status of the answer. */
    const send = async (name: keyof RoihuHandlers, body: object) => {
      const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
      await handlers[name]({ user: { id: 'u1' }, query: {}, body } as never, res as never);
      return res.status.mock.lastCall?.[0] ?? 200;
    };
    return { ...w, send };
  }

  it.each([
    ['cluster', { imageExists: true }],
    ['server', { config: containers }],
  ])('tell of a session started on the %s, opened and stopped', async (place, opts) => {
    const { onEvent, send } = open(opts);
    expect(await send('launchSession', launch)).toBe(200);
    await send('getSession', { report: R1 });
    await send('openSession', { report: R1 });
    await send('stopSession', { report: R1 });
    await send('stopSession', { report: R1 });
    expect(onEvent.mock.calls).toEqual([
      ['report.session.started', { report: R1, userId: 'u1', place }],
      ['report.session.opened', { report: R1, userId: 'u1' }],
      ['report.session.stopped', { report: R1, userId: 'u1' }],
    ]);
  });

  it('tell of a computer linked once and disconnected, which ends no session', async () => {
    const { onEvent, send } = open(local);
    expect(await send('linkMachine', { pairing: 'omicsbase-machine:lab' })).toBe(200);
    expect(await send('linkMachine', { pairing: 'omicsbase-machine:lab' })).toBe(409);
    expect(await send('openSession', { report: R1 })).toBe(200);
    expect(await send('stopSession', { report: R1 })).toBe(200);
    expect(onEvent.mock.calls).toEqual([
      ['report.machine.linked', { userId: 'u1' }],
      ['report.session.opened', { report: R1, userId: 'u1' }],
      ['report.machine.unlinked', { userId: 'u1' }],
    ]);
  });

  it('tell whose computer a pairing code linked, and of no refused code', async () => {
    const { client, onEvent, send } = open({});
    const code = pairingCode(await client.pair('u2'));
    expect(await send('claimPairing', { code, name: 'lab-pc' })).toBe(201);
    expect(await send('claimPairing', { code, name: 'lab-pc' })).toBe(404);
    expect(onEvent.mock.calls).toEqual([['report.machine.linked', { userId: 'u2' }]]);
  });

  it("tell of no other person's report, on the cluster or on a computer of one's own", async () => {
    const cluster = open({ imageExists: true, foreign: [R2] });
    expect(await cluster.send('launchSession', { ...launch, report: R2 })).toBe(404);
    expect(cluster.calls).toEqual([]);
    expect(cluster.onEvent).not.toHaveBeenCalled();

    const machine = open({ ...local, foreign: [R2] });
    await machine.client.link('u1', 'omicsbase-machine:lab');
    machine.onEvent.mockClear();
    expect(await machine.send('openSession', { report: R2 })).toBe(404);
    expect(await machine.send('stopSession', { report: R2 })).toBe(200);
    expect(machine.onEvent.mock.calls).toEqual([['report.machine.unlinked', { userId: 'u1' }]]);
  });

  it('tell of no end of a session whose job was not cancelled, and the user is told', async () => {
    const refused = fakeWorld({ imageExists: true, cancelStatus: 500 });
    await refused.client.launch('u1', R1, goodInput);
    const expired = fakeWorld({ imageExists: true });
    await expired.client.launch('u1', R1, goodInput);
    expired.expireToken();
    for (const [w, why] of [
      [refused, /^Roihu did not confirm .* It ends at its time limit/],
      [expired, /^Your CSC access token has expired.* It ends at its time limit/],
    ] as const) {
      w.onEvent.mockClear();
      expect(await w.client.stop('u1', R1)).toMatchObject({
        state: 'ended',
        message: expect.stringMatching(why),
      });
      expect(w.routes).toEqual({});
      expect(w.onEvent).not.toHaveBeenCalled();
    }
  });

  it.each([404, 500])('tell of the end of a session whose job had ended (%i)', async (status) => {
    const w = fakeWorld({ imageExists: true, cancelStatus: status });
    await w.client.launch('u1', R1, goodInput);
    Object.values(w.jobs).forEach((job) => {
      job.state = 'TIMEOUT';
    });
    expect(await w.client.stop('u1', R1)).toMatchObject({ message: 'Your session was stopped.' });
    expect(w.onEvent).toHaveBeenLastCalledWith('report.session.stopped', {
      report: R1,
      userId: 'u1',
    });
  });

  it('tell of nothing that was refused', async () => {
    const refused = open({ config: containers, full: true, foreign: [R2] });
    expect(await refused.send('launchSession', launch)).toBe(503);
    expect(await refused.send('launchSession', { report: R2 })).toBe(404);
    expect(await refused.send('openSession', { report: R1 })).toBe(404);
    expect(await refused.send('linkMachine', { pairing: 'not one' })).toBe(400);
    expect(refused.onEvent).not.toHaveBeenCalled();
    const cluster = open({ failJobSubmit: true });
    expect(await cluster.send('launchSession', launch)).toBe(502);
    expect(await cluster.send('launchSession', { report: R1 })).toBe(400);
    expect(cluster.onEvent).not.toHaveBeenCalled();
  });
});
