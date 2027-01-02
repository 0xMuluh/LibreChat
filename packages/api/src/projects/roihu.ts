import fs from 'fs';
import path from 'path';
import { logger, encryptV2, decryptV2 } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ReportEventListener } from './reportEvents';

/**
 * Reports on Roihu: each user's Reports agent runs as their own Slurm job on CSC's Roihu,
 * submitted through FirecREST with the user's CSC access token, and reached through its own
 * route on the OmicsBase relay (deployment/roihu in the omicsbase repo).
 */

/** The Reports image unless OMICSBASE_REPORTS_IMAGE names another. */
const DEFAULT_REPORTS_IMAGE = 'ghcr.io/0xmuluh/omicsbase-reports';

/**
 * The router is all a local install needs (it links users' machines); Roihu jobs and
 * machines that dial out to the relay need the rest, which is empty when not set.
 */
export interface RoihuConfig {
  routerUrl: string;
  routerSecret: string;
  firecrestUrl: string;
  system: string;
  /** The Reports image, without its tag. */
  image: string;
  imageTag: string;
  relayUrl: string;
  relayFingerprint: string;
  scriptsDir: string;
  /** This OmicsBase's address, which an attached machine connects to. */
  appUrl: string;
  /** The Reports address, where a browser reaches every session and machine. */
  reportsUrl: string;
  /** OMICSBASE_ADDONS_DISABLED, passed on to each Reports job. */
  addonsDisabled: string;
  /**
   * A local or server install's launcher of per-report session containers (reports_launcher.py
   * in the omicsbase repo) and its secret; set only with OMICSBASE_REPORTS_MODE=containers, so
   * the mode and the launcher cannot disagree, and empty where Reports runs elsewhere.
   */
  launcherUrl: string;
  launcherSecret: string;
}

/** Reads the configuration; null when no router is set up on this deployment. */
export function roihuConfig(env: NodeJS.ProcessEnv = process.env): RoihuConfig | null {
  if (!env.ROIHU_ROUTER_URL || !env.ROIHU_ROUTER_SECRET) {
    return null;
  }
  const containers = env.OMICSBASE_REPORTS_MODE === 'containers';
  return {
    routerUrl: env.ROIHU_ROUTER_URL,
    routerSecret: env.ROIHU_ROUTER_SECRET,
    firecrestUrl: env.ROIHU_FIRECREST_URL || 'https://api.roihu.csc.fi/v1',
    system: env.ROIHU_FIRECREST_SYSTEM || 'cpu',
    image: env.OMICSBASE_REPORTS_IMAGE || DEFAULT_REPORTS_IMAGE,
    imageTag: env.ROIHU_IMAGE_TAG || '',
    relayUrl: env.ROIHU_RELAY_URL || '',
    relayFingerprint: env.ROIHU_RELAY_FINGERPRINT || '',
    scriptsDir: env.ROIHU_SCRIPTS_DIR || '',
    appUrl: (env.DOMAIN_CLIENT || '').replace(/\/$/, ''),
    reportsUrl: env.OMICSBASE_OPENHANDS_PUBLIC_URL || '',
    addonsDisabled: env.OMICSBASE_ADDONS_DISABLED || '',
    launcherUrl: containers
      ? (env.OMICSBASE_REPORTS_LAUNCHER_URL || 'http://reports-launcher:18097').replace(/\/$/, '')
      : '',
    launcherSecret: containers ? env.OMICSBASE_REPORTS_LAUNCHER_SECRET || '' : '',
  };
}

export interface LaunchInput {
  project: string;
  cores: number;
  memory: number;
  hours: number;
  token: string;
}

/** Same rules as the launch form; returns an error message per invalid field. */
export function validateLaunch(body: unknown): {
  input?: LaunchInput;
  errors?: Record<string, string>;
} {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  const whole = (v: unknown, lo: number, hi: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
  if (typeof b.project !== 'string' || !/^project_\d{7}$/.test(b.project)) {
    errors.project = 'Enter a CSC project in the form project_1234567.';
  }
  if (!whole(b.cores, 1, 32)) {
    errors.cores = 'Enter a whole number from 1 to 32.';
  }
  if (!whole(b.memory, 2, 64)) {
    errors.memory = 'Enter a whole number from 2 to 64.';
  }
  if (!whole(b.hours, 1, 36)) {
    errors.hours = 'Enter a whole number from 1 to 36.';
  }
  if (typeof b.token !== 'string' || !b.token.trim() || b.token.length > 16384) {
    errors.token = 'Paste your CSC access token.';
  }
  if (Object.keys(errors).length) {
    return { errors };
  }
  return {
    input: {
      project: b.project as string,
      cores: b.cores as number,
      memory: b.memory as number,
      hours: b.hours as number,
      token: (b.token as string).trim(),
    },
  };
}

export type SessionState =
  | 'none'
  | 'preparing'
  | 'queued'
  | 'starting'
  | 'running'
  | 'ended'
  | 'unknown'
  /** An attached machine whose tunnel is down (switched off, or its container stopped). */
  | 'offline'
  /** A machine linked in the last minute that has not answered yet. */
  | 'linking';

export interface SessionView {
  state: SessionState;
  /**
   * The report a Roihu session serves. Absent for the user's own machine and for a session
   * started before sessions were per report; both serve every report.
   */
  report?: string;
  project?: string;
  cores?: number;
  memory?: number;
  hours?: number;
  endsAt?: number;
  message?: string;
  /** Name of the user's own machine, for an attached session. */
  machine?: string;
  /** When the session was launched, and when its CSC token expires if the token says. */
  launchedAt?: number;
  tokenExpires?: number;
  /**
   * While queued: since when the job waits for a node, Slurm's reason for the wait as Slurm
   * words it, and the start time Slurm expects, when it gives one.
   */
  queuedAt?: number;
  pendingReason?: string;
  expectedStart?: number;
}

/**
 * How to attach a machine here: with the relay, a one-time code and the command that uses it;
 * in a local install, the command that makes the machine print a pairing string to paste.
 */
export interface PairingView {
  command: string;
  code?: string;
  expires?: number;
  /** The server's clock (Unix time) when it answered, so a browser with another clock can
   * still count down to `expires`. */
  now?: number;
  /** The image the command runs, to download before the code is used. */
  image?: string;
}

/** What a newly paired machine needs to connect: the relay and its own session key. */
export interface AttachSettings {
  relayUrl: string;
  relayFingerprint: string;
  relayRemote: string;
  relayAuth: string;
  sessionKey: string;
}

/** A machine of the user's own: it dialled out to the relay ("attached"), or a local install
 * dials out to it ("linked"). */
interface AttachedMeta {
  kind: 'attached' | 'linked';
  name: string;
  /** When a machine was linked (Unix time), kept until it first answers. */
  linkedAt?: number;
}

interface JobMeta {
  kind?: undefined;
  /** The one report this job serves; absent for a job from before per-report sessions. */
  report?: string;
  project: string;
  cscUser: string;
  cores: number;
  memory: number;
  hours: number;
  jobId?: string;
  prepJobId?: string;
  token: string;
  launchedAt?: number;
  tokenExpires?: number;
}

/** A report's session container on a server install, made by the launcher with its route. */
interface ContainerMeta {
  kind: 'container';
  report: string;
  host: string;
  startedAt: number;
}

type RouteMeta = JobMeta | AttachedMeta | ContainerMeta;

/** Whether a route leads to a machine of the user's own rather than a Roihu job. */
function isMachine(meta: RouteMeta): meta is AttachedMeta {
  return meta.kind === 'attached' || meta.kind === 'linked';
}

function isContainer(meta: RouteMeta): meta is ContainerMeta {
  return meta.kind === 'container';
}

interface JobInfo {
  state: string;
  /** For a pending job, Slurm's estimate of the start, when it has one. */
  start?: number;
  end?: number;
  /** Why Slurm has not started the job yet ("Priority", "Resources", ...). */
  reason?: string;
}

interface RouterRoute {
  route: string;
  /** null for an attached machine, whose route does not expire. */
  expires: number | null;
  meta: RouteMeta;
  connected: boolean;
}

export interface RoihuDeps {
  config: () => RoihuConfig | null;
  fetch: typeof fetch;
  encrypt?: (value: string) => Promise<string>;
  decrypt?: (value: string) => Promise<string>;
  readScript?: (dir: string, name: string) => string;
  /** The user's report, or null: sessions start and open only for the user's own reports. */
  getChatProject: (userId: string, projectId: string) => Promise<unknown>;
  /** Told of each session started, opened or stopped and each computer linked or disconnected. */
  onEvent?: ReportEventListener;
}

export class UserFacingError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const ENDED = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMEOUT',
  'NODE_FAIL',
  'OUT_OF_MEMORY',
  'PREEMPTED',
  'BOOT_FAIL',
  'DEADLINE',
]);

function endedMessage(state: string, hours: number): string {
  if (state === 'TIMEOUT') {
    return `Your session reached its time limit of ${hours} hour${hours === 1 ? '' : 's'}.`;
  }
  if (state === 'CANCELLED') {
    return 'Your session was stopped.';
  }
  return `Your session ended (${state.toLowerCase()}).`;
}

/** How long a newly linked machine may take to answer before it counts as unreachable. */
const LINKING_SECONDS = 60;

/** A route outlives its job by this much, so the end is still reported. */
const ROUTE_GRACE_SECONDS = 15 * 60;

/** The `exp` claim of a JWT access token, if it is one; the token itself is not kept. */
function tokenExpiry(token: string): number | undefined {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return typeof exp === 'number' ? exp : undefined;
  } catch {
    return undefined;
  }
}

/** First word of a Slurm state ("CANCELLED by 123" -> "CANCELLED"). */
function slurmState(state: unknown): string {
  return String(state ?? '')
    .split(/\s+/)[0]
    .toUpperCase();
}

/**
 * A job time from FirecREST as a Unix time. Slurm has no time until the job starts or it has
 * an estimate, which arrives as 0, null or "Unknown".
 */
function jobTime(value: unknown): number | undefined {
  const seconds = Number(value ?? 0);
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : undefined;
}

/** Slurm's reason for a pending job; "None" is its word for no reason yet. */
function pendingReason(value: unknown): string | undefined {
  const reason = typeof value === 'string' ? value.trim().slice(0, 120) : '';
  return reason && reason.toLowerCase() !== 'none' ? reason : undefined;
}

interface AuthedRequest extends Request {
  user?: { id: string; _id?: { toString(): string } };
}

export interface RoihuClient {
  view(userId: string, report: string): Promise<SessionView>;
  list(userId: string): Promise<SessionView[]>;
  launch(userId: string, report: string, input: LaunchInput): Promise<SessionView>;
  /** A session container for the report, on a server install with a launcher. */
  start(userId: string, report: string): Promise<SessionView>;
  openLink(userId: string, report: string): Promise<string>;
  stop(userId: string, report: string): Promise<SessionView>;
  pair(userId: string): Promise<PairingView>;
  claim(code: string, name: string): Promise<AttachSettings>;
  link(userId: string, pairing: string): Promise<SessionView>;
}

type Handler = (req: AuthedRequest, res: Response) => Promise<Response>;

export interface RoihuHandlers {
  getSession: Handler;
  listSessions: Handler;
  launchSession: Handler;
  openSession: Handler;
  stopSession: Handler;
  startPairing: Handler;
  /** Public: an attached machine has no OmicsBase login; the one-time code is its credential. */
  claimPairing: Handler;
  linkMachine: Handler;
}

export function createRoihuClient(deps: RoihuDeps): RoihuClient {
  const encrypt = deps.encrypt ?? encryptV2;
  const decrypt = deps.decrypt ?? decryptV2;
  const readScript =
    deps.readScript ??
    ((dir: string, name: string) => fs.readFileSync(path.join(dir, name), 'utf8'));

  function config(): RoihuConfig {
    const c = deps.config();
    if (!c) {
      throw new UserFacingError(503, 'Reports on Roihu is not set up on this server.');
    }
    return c;
  }

  /** The router, or with `launcher` the launcher of session containers, each with its secret. */
  async function router(method: string, route: string, body?: unknown, launcher = false) {
    const c = config();
    const secret = launcher ? c.launcherSecret : c.routerSecret;
    const res = await deps.fetch(`${launcher ? c.launcherUrl : c.routerUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }

  async function firecrest(token: string, method: string, route: string, body?: unknown) {
    const c = config();
    const res = await deps.fetch(`${c.firecrestUrl}${route.replace('{system}', c.system)}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (res.status === 401) {
      throw new UserFacingError(
        401,
        'Your CSC access token was not accepted. It may have expired; get a new one from MyCSC.',
      );
    }
    return { status: res.status, data: data as Record<string, unknown> };
  }

  async function userRoutes(userId: string): Promise<RouterRoute[]> {
    const { status, data } = await router('GET', `/routes?user=${encodeURIComponent(userId)}`);
    if (status !== 200) {
      throw new Error(`router answered ${status}`);
    }
    return (data?.routes as RouterRoute[] | undefined) ?? [];
  }

  /**
   * The route that serves `report`: its own Roihu job or session container first, then a job
   * from before per-report sessions, then the user's own machine (both of those serve every
   * report).
   */
  function routeFor(routes: RouterRoute[], report: string): RouterRoute | null {
    const jobs = routes.filter((r) => !isMachine(r.meta)) as Array<
      RouterRoute & { meta: JobMeta | ContainerMeta }
    >;
    return (
      jobs.find((r) => r.meta.report === report) ??
      jobs.find((r) => r.meta.report == null) ??
      routes.find((r) => isMachine(r.meta)) ??
      null
    );
  }

  async function machineRoute(userId: string): Promise<RouterRoute | null> {
    return (await userRoutes(userId)).find((r) => isMachine(r.meta)) ?? null;
  }

  /**
   * Slurm state of a job and, once it runs, its start and end time (start plus time limit).
   * While it is pending, the reason for the wait and the start Slurm expects, if any.
   */
  async function jobInfo(token: string, jobId?: string): Promise<JobInfo | null> {
    if (!jobId) {
      return null;
    }
    const { status, data } = await firecrest(token, 'GET', `/compute/{system}/jobs/${jobId}`);
    if (status !== 200) {
      return null;
    }
    const job = (
      data?.jobs as
        | Array<{
            status?: { state?: string; stateReason?: unknown };
            time?: { start?: unknown; end?: unknown };
          }>
        | undefined
    )?.[0];
    if (!job) {
      return null;
    }
    return {
      state: slurmState(job.status?.state),
      start: jobTime(job.time?.start),
      end: jobTime(job.time?.end),
      reason: pendingReason(job.status?.stateReason),
    };
  }

  async function removeRoute(userId: string, route: string) {
    await router('DELETE', `/routes/${route}?user=${encodeURIComponent(userId)}`);
  }

  async function view(userId: string, report: string): Promise<SessionView> {
    const r = routeFor(await userRoutes(userId), report);
    return r ? viewRoute(userId, r) : { state: 'none' };
  }

  /** Every live session of the user's, as each report's Workspace lists them. */
  async function list(userId: string): Promise<SessionView[]> {
    const views = await Promise.all((await userRoutes(userId)).map((r) => viewRoute(userId, r)));
    return views.filter((v) => v.state !== 'ended' && v.state !== 'none');
  }

  async function viewRoute(userId: string, r: RouterRoute): Promise<SessionView> {
    const m = r.meta;
    if (isMachine(m)) {
      if (m.linkedAt == null) {
        return { state: r.connected ? 'running' : 'offline', machine: m.name };
      }
      if (r.connected) {
        const reached = { kind: m.kind, name: m.name };
        await router('PUT', `/routes/${r.route}/meta`, { user: userId, meta: reached });
        return { state: 'running', machine: m.name };
      }
      if (Date.now() / 1000 - m.linkedAt < LINKING_SECONDS) {
        return { state: 'linking', machine: m.name };
      }
      return {
        state: 'offline',
        machine: m.name,
        message: `OmicsBase cannot reach ${m.name} on port 8443. Check that this computer can reach it, or Disconnect.`,
      };
    }
    // The launcher removes the route within a minute of the container's end.
    if (isContainer(m)) {
      return {
        report: m.report,
        launchedAt: m.startedAt,
        state: r.connected ? 'running' : 'starting',
      };
    }
    const base = {
      report: m.report,
      project: m.project,
      cores: m.cores,
      memory: m.memory,
      hours: m.hours,
      launchedAt: m.launchedAt,
      tokenExpires: m.tokenExpires,
    };
    let token: string;
    try {
      token = await decrypt(m.token);
    } catch {
      return { ...base, state: r.connected ? 'running' : 'unknown' };
    }
    let prepInfo: JobInfo | null;
    let jobInfoNow: JobInfo | null;
    try {
      [prepInfo, jobInfoNow] = await Promise.all([
        jobInfo(token, m.prepJobId),
        jobInfo(token, m.jobId),
      ]);
    } catch (e) {
      if (e instanceof UserFacingError && e.status === 401) {
        return {
          ...base,
          state: r.connected ? 'running' : 'unknown',
          message:
            'Your CSC access token has expired, so OmicsBase can no longer check or stop this session.',
        };
      }
      throw e;
    }
    const prep = prepInfo?.state ?? null;
    const job = jobInfoNow?.state ?? null;
    // The session job waits on preparation, so it can never start: cancel it and clear the way.
    if (prep && ENDED.has(prep) && prep !== 'COMPLETED') {
      if (m.jobId) {
        await firecrest(token, 'DELETE', `/compute/{system}/jobs/${m.jobId}`);
      }
      await removeRoute(userId, r.route);
      return {
        report: m.report,
        state: 'ended',
        message: 'Preparing the Reports image failed. Launch again to retry.',
      };
    }
    if (job && ENDED.has(job)) {
      await removeRoute(userId, r.route);
      return { report: m.report, state: 'ended', message: endedMessage(job, m.hours) };
    }
    if (prep === 'PENDING' || prep === 'RUNNING') {
      return { ...base, state: 'preparing' };
    }
    if (job === 'PENDING') {
      return {
        ...base,
        state: 'queued',
        // The wait for a node starts when preparation ends, or at the launch without one.
        queuedAt: prepInfo?.end ?? m.launchedAt,
        pendingReason: jobInfoNow?.reason,
        expectedStart: jobInfoNow?.start,
      };
    }
    if (job === 'RUNNING') {
      // The route was made before the job queued; from its start it lasts as long as the job.
      const start = jobInfoNow?.start;
      const expires = start && start + m.hours * 3600 + ROUTE_GRACE_SECONDS;
      if (expires && r.expires !== expires) {
        await router('PUT', `/routes/${r.route}/expires`, { user: userId, expires });
      }
      return { ...base, endsAt: jobInfoNow?.end, state: r.connected ? 'running' : 'starting' };
    }
    return { ...base, state: 'unknown' };
  }

  /** The settings `what` needs, or a 503 naming what is missing here. */
  function configFor(what: string, fields: Array<keyof RoihuConfig>): RoihuConfig {
    const c = config();
    if (fields.some((field) => !c[field])) {
      throw new UserFacingError(503, `${what} is not set up on this server.`);
    }
    return c;
  }

  async function requireOwnReport(userId: string, report: string): Promise<void> {
    if (!(await deps.getChatProject(userId, report))) {
      throw new UserFacingError(404, 'Report not found.');
    }
  }

  async function launch(userId: string, report: string, input: LaunchInput): Promise<SessionView> {
    const c = configFor('Reports on Roihu', [
      'imageTag',
      'scriptsDir',
      'relayUrl',
      'relayFingerprint',
    ]);
    await requireOwnReport(userId, report);
    const jobs = (await userRoutes(userId)).filter((r) => !isMachine(r.meta)) as Array<
      RouterRoute & { meta: JobMeta | ContainerMeta }
    >;
    const busy = 'This report already has a Reports session.';
    if (jobs.some((r) => r.meta.report === report)) {
      throw new UserFacingError(409, busy);
    }
    if (jobs.some((r) => r.meta.report == null)) {
      throw new UserFacingError(
        409,
        'Your earlier Reports session serves all your reports. Stop it first.',
      );
    }
    const info = await firecrest(input.token, 'GET', '/status/{system}/userinfo');
    const user = (info.data?.user as { name?: string } | undefined)?.name;
    if (info.status !== 200 || !user) {
      throw new UserFacingError(502, 'Roihu did not answer. Try again in a moment.');
    }
    const groups = ((info.data?.groups as Array<{ name?: string }> | undefined) ?? []).map(
      (g) => g.name,
    );
    if (!groups.includes(input.project)) {
      throw new UserFacingError(
        403,
        `Your CSC account is not a member of ${input.project}. Check the project in MyCSC.`,
      );
    }

    const base = `/scratch/${input.project}/omicsbase-reports`;
    // Another image has its own folder, so the SIF of one image never stands in for another's.
    const images =
      c.image === DEFAULT_REPORTS_IMAGE
        ? `${base}/images`
        : `${base}/images/${c.image.replace(/[^\w.-]+/g, '_')}`;
    const state = `${base}/users/${user}`;
    const sif = `${images}/omicsbase-reports_${c.imageTag}.sif`;
    for (const dir of [images, `${state}/logs`]) {
      const res = await firecrest(input.token, 'POST', '/filesystem/{system}/ops/mkdir', {
        sourcePath: dir,
        parent: true,
      });
      if (res.status >= 300) {
        throw new UserFacingError(
          502,
          `Could not create ${dir} on Roihu. Check that ${input.project} has scratch space.`,
        );
      }
    }
    await firecrest(input.token, 'PUT', '/filesystem/{system}/ops/chmod', {
      sourcePath: state,
      mode: '700',
    });
    const needsImage =
      (
        await firecrest(
          input.token,
          'GET',
          `/filesystem/{system}/ops/stat?path=${encodeURIComponent(sif)}`,
        )
      ).status !== 200;

    const meta: RouteMeta = {
      report,
      project: input.project,
      cscUser: user,
      cores: input.cores,
      memory: input.memory,
      hours: input.hours,
      token: await encrypt(input.token),
      launchedAt: Math.floor(Date.now() / 1000),
      tokenExpires: tokenExpiry(input.token),
    };
    // The longest a route may last, so a long queue cannot outlast it; view() shortens it to
    // the job's own end once the job starts.
    const created = await router('POST', '/routes', { user: userId, hours: 36, meta });
    // The router refuses a second route for the report, so a launch that raced this one past
    // the check above submits no job.
    if (created.status === 409) {
      throw new UserFacingError(409, busy);
    }
    if (created.status !== 201) {
      throw new UserFacingError(503, 'No free Reports slot right now. Try again later.');
    }
    const route = created.data as {
      route: string;
      relay_remote: string;
      relay_auth: string;
      session_key: string;
    };

    const submit = async (job: Record<string, unknown>) => {
      const res = await firecrest(input.token, 'POST', '/compute/{system}/jobs', { job });
      const jobId = (res.data?.jobId as string | undefined) ?? undefined;
      if (res.status >= 300 || !jobId) {
        throw new UserFacingError(
          502,
          'Roihu did not accept the job. Check the project and try again.',
        );
      }
      return String(jobId);
    };

    try {
      if (needsImage) {
        meta.prepJobId = await submit({
          name: 'omicsbase-reports-prepare',
          account: input.project,
          partition: 'small',
          workingDirectory: state,
          standardOutput: `${state}/logs/prepare-%j.out`,
          standardError: `${state}/logs/prepare-%j.out`,
          cpusPerTask: 8,
          memoryPerNode: 64 * 1024,
          timeLimit: 60,
          env: {
            REPORTS_TAG: c.imageTag,
            REPORTS_IMAGES: images,
            OMICSBASE_REPORTS_IMAGE: c.image,
          },
          script: readScript(c.scriptsDir, 'pull_image.sbatch'),
        });
      }
      let script = readScript(c.scriptsDir, 'reports.sbatch');
      if (meta.prepJobId) {
        script = script.replace(/^(#!.*\n)/, `$1#SBATCH --dependency=afterok:${meta.prepJobId}\n`);
      }
      meta.jobId = await submit({
        name: 'omicsbase-reports',
        account: input.project,
        partition: 'interactive',
        workingDirectory: state,
        standardOutput: `${state}/logs/reports-%j.out`,
        standardError: `${state}/logs/reports-%j.out`,
        cpusPerTask: input.cores,
        memoryPerNode: input.memory * 1024,
        timeLimit: input.hours * 60,
        env: {
          REPORTS_IMAGE: sif,
          REPORTS_STATE: state,
          REPORTS_REPORT: report,
          SESSION_KEY: route.session_key,
          RELAY_URL: c.relayUrl,
          RELAY_FINGERPRINT: c.relayFingerprint,
          RELAY_REMOTE: route.relay_remote,
          RELAY_AUTH: route.relay_auth,
          OMICSBASE_ADDONS_DISABLED: c.addonsDisabled,
        },
        script,
      });
      const saved = await router('PUT', `/routes/${route.route}/meta`, { user: userId, meta });
      if (saved.status !== 204) {
        throw new Error(`router answered ${saved.status} when saving the session`);
      }
    } catch (e) {
      for (const id of [meta.jobId, meta.prepJobId]) {
        if (id) {
          await firecrest(input.token, 'DELETE', `/compute/{system}/jobs/${id}`).catch(
            () => undefined,
          );
        }
      }
      await removeRoute(userId, route.route).catch(() => undefined);
      throw e;
    }
    deps.onEvent?.('report.session.started', { report, userId, place: 'cluster' });
    return {
      report,
      state: needsImage ? 'preparing' : 'queued',
      project: input.project,
      cores: input.cores,
      memory: input.memory,
      hours: input.hours,
    };
  }

  /** A session container for one of the user's own reports on this server, from the launcher. */
  async function start(userId: string, report: string): Promise<SessionView> {
    configFor('Reports sessions', ['launcherUrl', 'launcherSecret']);
    await requireOwnReport(userId, report);
    const { status, data } = await router('POST', '/sessions', { user: userId, report }, true);
    if (status === 409) {
      throw new UserFacingError(409, 'This report already has a Reports session.');
    }
    if (status === 429 && data?.code === 'user_full') {
      throw new UserFacingError(
        429,
        'You have as many Reports sessions open as this server allows. Stop one to start another.',
      );
    }
    if (status === 503 && data?.code === 'full') {
      throw new UserFacingError(
        503,
        'All Reports sessions of this server are in use. Stop one of yours, or try again later.',
      );
    }
    if (status !== 201) {
      throw new Error(`launcher answered ${status}`);
    }
    deps.onEvent?.('report.session.started', { report, userId, place: 'server' });
    return { report, state: 'starting', launchedAt: Math.floor(Date.now() / 1000) };
  }

  async function openLink(userId: string, report: string): Promise<string> {
    // The user's own machine serves every report, so its route does not say whose this one is.
    await requireOwnReport(userId, report);
    const r = routeFor(await userRoutes(userId), report);
    if (!r) {
      throw new UserFacingError(404, 'You have no Reports session on Roihu.');
    }
    const { status, data } = await router('POST', `/routes/${r.route}/link`, { user: userId });
    if (status !== 200 || !data?.url) {
      throw new UserFacingError(404, 'You have no Reports session on Roihu.');
    }
    deps.onEvent?.('report.session.opened', { report, userId });
    return data.url as string;
  }

  async function stop(userId: string, report: string): Promise<SessionView> {
    const r = routeFor(await userRoutes(userId), report);
    if (!r) {
      return { state: 'none' };
    }
    const m = r.meta;
    if (isMachine(m)) {
      await removeRoute(userId, r.route);
      deps.onEvent?.('report.machine.unlinked', { userId });
      return {
        state: 'ended',
        message:
          m.kind === 'attached'
            ? `${m.name} is disconnected and can no longer reach OmicsBase. Remove its container there: docker rm -f omicsbase-reports`
            : `Disconnected from ${m.name}. Its container keeps running there; remove it with docker rm -f omicsbase-reports.`,
      };
    }
    if (isContainer(m)) {
      const { status } = await router(
        'DELETE',
        `/sessions/${r.route}?user=${encodeURIComponent(userId)}`,
        undefined,
        true,
      );
      if (status !== 204 && status !== 404) {
        throw new Error(`launcher answered ${status}`);
      }
      deps.onEvent?.('report.session.stopped', { report: m.report, userId });
      return { report: m.report, state: 'ended', message: 'Your session was stopped.' };
    }
    /** Why the session's job may still be running. */
    let problem: string | undefined;
    try {
      const token = await decrypt(m.token);
      for (const id of [m.jobId, m.prepJobId]) {
        const answer = id && (await firecrest(token, 'DELETE', `/compute/{system}/jobs/${id}`));
        // Preparing the image is no session, and usually ended long ago.
        if (!answer || id !== m.jobId || answer.status < 300 || answer.status === 404) {
          continue;
        }
        // Cancelling a job that has ended is an error as well; its state tells the two apart.
        const state = (await jobInfo(token, id))?.state;
        if (!state || !ENDED.has(state)) {
          problem = 'Roihu did not confirm that the job was cancelled.';
        }
      }
    } catch (e) {
      if (!(e instanceof UserFacingError && e.status === 401)) {
        throw e;
      }
      problem = 'Your CSC access token has expired, so the job could not be cancelled from here.';
    }
    await removeRoute(userId, r.route);
    if (problem) {
      return {
        report: m.report,
        state: 'ended',
        message: `${problem} It ends at its time limit, or cancel it in the Roihu web interface.`,
      };
    }
    if (m.report) {
      deps.onEvent?.('report.session.stopped', { report: m.report, userId });
    }
    return { report: m.report, state: 'ended', message: 'Your session was stopped.' };
  }

  /** A machine's page server answers only to the names it is given, beside localhost. */
  function allowedHosts({ appUrl, reportsUrl }: RoihuConfig): string[] {
    const names = [appUrl, reportsUrl].filter(Boolean).map((url) => new URL(url).hostname);
    return names.length ? [`-e OH_ALLOWED_HOSTS=${[...new Set(names)].join(',')}`] : [];
  }

  async function pair(userId: string): Promise<PairingView> {
    if (await machineRoute(userId)) {
      throw new UserFacingError(
        409,
        'Your own computer is already connected. Disconnect it first.',
      );
    }
    if (!config().relayUrl) {
      const local = configFor('Using your own computer', ['imageTag']);
      return {
        command: [
          'docker run -d --restart unless-stopped --name omicsbase-reports -p 8443:8443',
          '-v omicsbase-reports:/home/openhands -v omicsbase-projects:/projects',
          ...allowedHosts(local),
          `${local.image}:${local.imageTag}`,
          'serve --address <name or IP of that computer>',
        ].join(' '),
      };
    }
    const c = configFor('Pairing a computer', [
      'imageTag',
      'relayUrl',
      'relayFingerprint',
      'appUrl',
    ]);
    const { status, data } = await router('POST', '/pairings', { user: userId });
    if (status !== 201 || !data?.code) {
      throw new Error(`router answered ${status} to a pairing request`);
    }
    const code = data.code as string;
    const image = `${c.image}:${c.imageTag}`;
    const command = [
      'docker run -d --restart unless-stopped --name omicsbase-reports',
      '-v omicsbase-reports:/home/openhands -v omicsbase-projects:/projects',
      ...allowedHosts(c),
      image,
      `${c.appUrl} --pair ${code} --name "$(hostname)"`,
    ].join(' ');
    return {
      code,
      expires: data.expires as number,
      now: Math.floor(Date.now() / 1000),
      image,
      command,
    };
  }

  async function claim(code: string, name: string): Promise<AttachSettings> {
    const c = configFor('Pairing a computer', ['relayUrl', 'relayFingerprint']);
    const { status, data } = await router('POST', '/pairings/claim', { code, name });
    if (status === 404) {
      throw new UserFacingError(404, 'This pairing code is unknown, used or expired.');
    }
    if (status === 409) {
      throw new UserFacingError(409, 'This account already has a computer of its own connected.');
    }
    if (status !== 201 || !data?.session_key) {
      throw new Error(`router answered ${status} to a pairing claim`);
    }
    deps.onEvent?.('report.machine.linked', { userId: data.user as string });
    return {
      relayUrl: c.relayUrl,
      relayFingerprint: c.relayFingerprint,
      relayRemote: data.relay_remote as string,
      relayAuth: data.relay_auth as string,
      sessionKey: data.session_key as string,
    };
  }

  /** A local install dials out to the user's machine, which printed this pairing string. */
  async function link(userId: string, pairing: string): Promise<SessionView> {
    /* With a relay, machines dial out to it; never let a user point this server elsewhere. */
    if (config().relayUrl) {
      throw new UserFacingError(
        404,
        'Pairing strings are for local installs. Use the pairing code instead.',
      );
    }
    if (await machineRoute(userId)) {
      throw new UserFacingError(
        409,
        'Your own computer is already connected. Disconnect it first.',
      );
    }
    const { status } = await router('POST', '/links', { user: userId, pairing });
    if (status === 400) {
      throw new UserFacingError(
        400,
        'That is not a pairing string. Copy the whole line that starts with omicsbase-machine:',
      );
    }
    if (status === 409) {
      throw new UserFacingError(
        409,
        'Your own computer is already connected. Disconnect it first.',
      );
    }
    if (status !== 201) {
      throw new Error(`router answered ${status} to a link request`);
    }
    deps.onEvent?.('report.machine.linked', { userId });
    /* The tunnel and the machine's agent need a moment: until it first answers, view() says
     * it is connecting, not that the machine is switched off. */
    const r = await machineRoute(userId);
    if (!r) {
      return { state: 'none' };
    }
    if (r.meta.kind === 'linked') {
      const meta = { ...r.meta, linkedAt: Math.floor(Date.now() / 1000) };
      await router('PUT', `/routes/${r.route}/meta`, { user: userId, meta });
      return viewRoute(userId, { ...r, meta });
    }
    return viewRoute(userId, r);
  }

  return { view, list, launch, start, openLink, stop, pair, claim, link };
}

/** OmicsBase report (project) ids are MongoDB object ids. */
const REPORT_ID = /^[a-f0-9]{24}$/;

/** The report a session request is about: `?report=` or, for a launch, the body's `report`. */
function requestedReport(req: AuthedRequest): string {
  const fromQuery = (req.query as Record<string, unknown> | undefined)?.report;
  const fromBody = ((req.body ?? {}) as Record<string, unknown>).report;
  const report = typeof fromQuery === 'string' ? fromQuery : fromBody;
  if (typeof report !== 'string' || !REPORT_ID.test(report)) {
    throw new UserFacingError(400, 'Open a report first.');
  }
  return report;
}

/** Sends a UserFacingError's own message; anything else is logged and kept generic. */
function sendError(res: Response, e: unknown): Response {
  if (e instanceof UserFacingError) {
    return res.status(e.status).json({ error: e.message });
  }
  logger.error('[roihu] request failed', { error: (e as Error).message });
  return res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
}

export function createRoihuHandlers(deps: RoihuDeps): RoihuHandlers {
  const client = createRoihuClient(deps);

  const wrap =
    (fn: (userId: string, req: AuthedRequest) => Promise<unknown>): Handler =>
    async (req, res) => {
      const userId = req.user?.id ?? req.user?._id?.toString() ?? '';
      res.setHeader('Cache-Control', 'no-store');
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      try {
        return res.json(await fn(userId, req));
      } catch (e) {
        return sendError(res, e);
      }
    };

  return {
    getSession: wrap((userId, req) => client.view(userId, requestedReport(req))),
    listSessions: wrap(async (userId) => ({ sessions: await client.list(userId) })),
    launchSession: async (req: AuthedRequest, res: Response): Promise<Response> => {
      // A server install with a launcher starts a container: no form to fill in.
      if (deps.config()?.launcherUrl) {
        return wrap((userId, r) => client.start(userId, requestedReport(r)))(req, res);
      }
      const { input, errors } = validateLaunch(req.body);
      if (!input) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(400).json({ error: 'Check the highlighted fields.', fields: errors });
      }
      return wrap((userId, r) => client.launch(userId, requestedReport(r), input))(req, res);
    },
    openSession: wrap(async (userId, req) => ({
      url: await client.openLink(userId, requestedReport(req)),
    })),
    stopSession: wrap((userId, req) => client.stop(userId, requestedReport(req))),
    startPairing: wrap((userId) => client.pair(userId)),
    linkMachine: async (req: AuthedRequest, res: Response): Promise<Response> => {
      const { pairing } = (req.body ?? {}) as { pairing?: unknown };
      if (typeof pairing !== 'string' || !pairing.trim() || pairing.length > 4096) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(400).json({ error: 'Paste the pairing string your computer printed.' });
      }
      return wrap((userId) => client.link(userId, pairing))(req, res);
    },
    claimPairing: async (req: AuthedRequest, res: Response): Promise<Response> => {
      res.setHeader('Cache-Control', 'no-store');
      const { code, name } = (req.body ?? {}) as { code?: unknown; name?: unknown };
      if (typeof code !== 'string' || !code.trim() || code.length > 32) {
        return res.status(400).json({ error: 'A pairing code is required.' });
      }
      try {
        const machine = typeof name === 'string' ? name.slice(0, 64) : '';
        return res.status(201).json(await client.claim(code, machine));
      } catch (e) {
        return sendError(res, e);
      }
    },
  };
}
