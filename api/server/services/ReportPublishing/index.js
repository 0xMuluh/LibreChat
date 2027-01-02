/**
 * Publishing a report's rendered site at /r/<name>/ on the OmicsBase host.
 *
 * The browser takes the site (a zip) from the author's Reports session and uploads it here; it
 * is unpacked into <OMICSBASE_PUBLISH_DIR>/live/<name>, which Caddy serves. Caddy asks `check`
 * on every request whether the visitor may see the file. Private reports need a pass: a signed
 * cookie for that report only, given by `pass` to a signed-in visitor who may see it.
 *
 * Published pages run their authors' scripts on this host, so Caddy serves them in a sandbox
 * (Content-Security-Policy: sandbox, no allow-same-origin). Each page gets a stand-in for
 * localStorage, which Quarto's light/dark switch reads and a sandboxed page may not touch.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');
const { isDeepStrictEqual } = require('util');
const { logger } = require('@librechat/data-schemas');
const { PublishedReport, ReportSnapshot } = require('./models');

const GiB = 1024 ** 3;
const NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;
const PASS_HOURS = 12;
const KEEP_UNPUBLISHED_DAYS = 30;
const MAX_ENTRIES = 50000;
const CACHE_MS = 30 * 1000;
/** Last-version copies are named last--<random>; a published name never holds "--". */
const SNAPSHOT_PREFIX = 'last--';

const SHIM =
  '<script>try{window.localStorage}catch(e){var m=new Map(),s={getItem:function(k){return m.has(k)?m.get(k):null},' +
  'setItem:function(k,v){m.set(k,String(v))},removeItem:function(k){m.delete(k)},clear:function(){m.clear()},' +
  'key:function(i){return Array.from(m.keys())[i]||null},get length(){return m.size}};' +
  "Object.defineProperty(window,'localStorage',{value:s,configurable:true});" +
  "Object.defineProperty(window,'sessionStorage',{value:s,configurable:true})}</script>";
const ROBOTS = '<meta name="robots" content="noindex" data-omicsbase-robots>';
const ROBOTS_TAG = /<meta name="robots" content="noindex" data-omicsbase-robots>/g;

class PublishError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function settings(env = process.env) {
  const dir = env.OMICSBASE_PUBLISH_DIR;
  if (!dir) {
    return null;
  }
  return {
    dir,
    maxBytes: Number(env.OMICSBASE_PUBLISH_MAX_BYTES) || 5 * GiB,
    minFreeBytes: Number(env.OMICSBASE_PUBLISH_MIN_FREE_BYTES) || 10 * GiB,
    secret: crypto
      .createHmac('sha256', env.JWT_SECRET || '')
      .update('omicsbase-report-pass')
      .digest(),
  };
}

const live = (cfg, name) => path.join(cfg.dir, 'live', name);

/** "Gut microbiome: alpha" -> "gut-microbiome-alpha-k3f9q2" */
function newName(title) {
  const slug = String(title || 'report')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');
  const suffix = crypto
    .randomBytes(6)
    .toString('base64url')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return `${slug || 'report'}-${suffix.slice(0, 6).padEnd(6, '0')}`;
}

function cleanEmails(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const emails = list
    .map((e) => String(e).trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  return [...new Set(emails)].slice(0, 500);
}

function view(record) {
  if (!record) {
    return null;
  }
  return {
    name: record.name,
    url: `/r/${record.name}/`,
    visibility: record.visibility,
    emails: record.emails,
    signedIn: record.signedIn,
    indexable: record.indexable,
    bytes: record.bytes,
    files: record.files,
    excluded: record.excluded,
    publishedAt: record.publishedAt,
    unpublishedAt: record.unpublishedAt,
    live: !!record.publishedAt && !record.unpublishedAt,
  };
}

/** Who may see a report's site. */
function access({ visibility, emails, signedIn }) {
  return { visibility, emails: [...emails], signedIn };
}

function htmlFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...htmlFiles(full));
    } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function footer(date) {
  const when = date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return (
    '<div data-omicsbase-published style="margin:2rem auto 1rem;text-align:center;font:13px/1.4 ' +
    'system-ui,sans-serif;opacity:.7">Published from <a href="/">OmicsBase</a> on ' +
    `${when}.</div>`
  );
}

/** The stand-in for localStorage, the robots tag and, unless `published` is false, the
 * "Published from OmicsBase" line. */
function preparePages(dir, { indexable, date, published = true }) {
  for (const file of htmlFiles(dir)) {
    let html = fs.readFileSync(file, 'utf8');
    const head = html.match(/<head(\s[^>]*)?>/i);
    const top = SHIM + (indexable ? '' : ROBOTS);
    html = head
      ? html.slice(0, head.index + head[0].length) + top + html.slice(head.index + head[0].length)
      : top + html;
    if (published) {
      const end = html.toLowerCase().lastIndexOf('</body>');
      html = end >= 0 ? html.slice(0, end) + footer(date) + html.slice(end) : html + footer(date);
    }
    fs.writeFileSync(file, html);
  }
}

function setRobots(dir, indexable) {
  if (!fs.existsSync(dir)) {
    return;
  }
  for (const file of htmlFiles(dir)) {
    const html = fs.readFileSync(file, 'utf8');
    const bare = html.replace(ROBOTS_TAG, '');
    const next = indexable ? bare : bare.replace(SHIM, SHIM + ROBOTS);
    if (next !== html) {
      fs.writeFileSync(file, next);
    }
  }
}

/** Unpack a zip into `dest`, counting the real bytes; refuses paths outside `dest`. */
function unzip(zipPath, dest, maxBytes) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, strictFileNames: true }, (err, zip) => {
      if (err || !zip) {
        return reject(new PublishError(400, 'The site archive could not be read.'));
      }
      let total = 0;
      let files = 0;
      let done = false;
      const fail = (error) => {
        if (!done) {
          done = true;
          try {
            zip.close();
          } catch {
            /* a read stream may still be open; the promise is settled either way */
          }
          reject(error);
        }
      };
      zip.on('error', () => fail(new PublishError(400, 'The site archive could not be read.')));
      zip.on('end', () => {
        if (!done) {
          done = true;
          resolve({ bytes: total, files });
        }
      });
      zip.on('entry', (entry) => {
        if (/\/$/.test(entry.fileName)) {
          return zip.readEntry();
        }
        const target = path.resolve(dest, entry.fileName);
        if (!target.startsWith(path.resolve(dest) + path.sep)) {
          return fail(new PublishError(400, `Refused a file outside the site: ${entry.fileName}`));
        }
        if (++files > MAX_ENTRIES) {
          return fail(new PublishError(413, `The site has more than ${MAX_ENTRIES} files.`));
        }
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) {
            return fail(new PublishError(400, 'The site archive could not be read.'));
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const out = fs.createWriteStream(target, { flags: 'wx' });
          stream.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
              stream.destroy();
              out.destroy();
              fail(new PublishError(413, 'The site is larger than the publishing limit.'));
            }
          });
          stream.on('error', () =>
            fail(new PublishError(400, 'The site archive could not be read.')),
          );
          out.on('error', (e) => fail(e));
          out.on('finish', () => zip.readEntry());
          stream.pipe(out);
        });
      });
      zip.readEntry();
    });
  });
}

function signPass(cfg, record, userId) {
  const exp = Date.now() + PASS_HOURS * 3600 * 1000;
  const body = `${record.name}.${record.passVersion}.${userId}.${exp}`;
  const sig = crypto.createHmac('sha256', cfg.secret).update(body).digest('base64url');
  return `${Buffer.from(body).toString('base64url')}.${sig}`;
}

function passIsValid(cfg, record, token) {
  const [b64, sig] = String(token || '').split('.');
  if (!b64 || !sig) {
    return false;
  }
  const body = Buffer.from(b64, 'base64url').toString();
  const expected = crypto.createHmac('sha256', cfg.secret).update(body).digest('base64url');
  if (
    sig.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  ) {
    return false;
  }
  const [name, version, , exp] = body.split('.');
  return name === record.name && Number(version) === record.passVersion && Number(exp) > Date.now();
}

function cookieValue(header, key) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === key) {
      return part.slice(i + 1).trim();
    }
  }
  return null;
}

function page(title, text) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return (
    `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(title)}</title>` +
    '<body style="font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1rem">' +
    `<h1 style="font-size:1.4rem">${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">OmicsBase</a></p>`
  );
}

/** A last-version copy as the access check sees a publication: private, its author only. */
function asPrivate(snapshot) {
  return (
    snapshot && {
      ...snapshot,
      visibility: 'private',
      emails: [],
      signedIn: false,
      publishedAt: snapshot.takenAt,
      unpublishedAt: null,
    }
  );
}

function snapshotView(record) {
  return (
    record && {
      url: `/r/${record.name}/`,
      takenAt: record.takenAt,
      renderedAt: record.renderedAt,
    }
  );
}

/**
 * deps: getChatProject(userId, projectId), getUserById(userId, fields), and optionally
 * onEvent(event, payload), told when a report's access changes and when its site is published or
 * taken down.
 */
function createReportPublishing(deps, env = process.env) {
  const cache = new Map();

  function config() {
    const cfg = settings(env);
    if (!cfg) {
      throw new PublishError(501, 'Publishing reports is not set up on this server.');
    }
    return cfg;
  }

  async function byName(name) {
    const hit = cache.get(name);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      return hit.record;
    }
    let record = name.startsWith(SNAPSHOT_PREFIX)
      ? asPrivate(await ReportSnapshot.findOne({ name }).lean())
      : await PublishedReport.findOne({ name }).lean();
    if (record && !(await deps.getUserById(record.user, '_id'))) {
      record = null; // the author's account is gone
    }
    cache.set(name, { record, at: Date.now() });
    return record;
  }

  async function ownReport(userId, projectId) {
    const project = await deps.getChatProject(userId, projectId);
    if (!project) {
      throw new PublishError(404, 'Report not found.');
    }
    return project;
  }

  async function status(userId, projectId) {
    const cfg = config();
    await ownReport(userId, projectId);
    const record = await PublishedReport.findOne({ projectId, user: userId }).lean();
    return { publication: view(record), maxBytes: cfg.maxBytes };
  }

  async function saveSettings(userId, projectId, body = {}) {
    const cfg = config();
    const project = await ownReport(userId, projectId);
    const visibility = body.visibility === 'public' ? 'public' : 'private';
    const next = {
      visibility,
      emails: cleanEmails(body.emails),
      signedIn: visibility === 'private' && !!body.signedIn,
      indexable: visibility === 'public' && !!body.indexable,
      title: project.name,
    };
    let record = await PublishedReport.findOne({ projectId, user: userId });
    const before = record && access(record);
    if (!record) {
      record = new PublishedReport({
        ...next,
        projectId,
        user: userId,
        name: newName(project.name),
      });
    } else {
      const narrowed =
        record.visibility !== next.visibility ||
        record.signedIn !== next.signedIn ||
        record.emails.some((e) => !next.emails.includes(e));
      Object.assign(record, next);
      if (narrowed) {
        record.passVersion += 1;
      }
    }
    await record.save();
    cache.delete(record.name);
    const after = access(record);
    if (!isDeepStrictEqual(before, after)) {
      const { name } = record;
      deps.onEvent?.('report.access.changed', { report: projectId, userId, name, ...after });
    }
    setRobots(live(cfg, record.name), record.indexable);
    return view(record.toObject());
  }

  async function freeBytes(dir) {
    const stats = await fs.promises.statfs(dir);
    return stats.bavail * stats.bsize;
  }

  /** Before multer writes the upload: limits and free disk space. */
  async function precheck(userId, projectId, contentLength) {
    const cfg = config();
    await ownReport(userId, projectId);
    const record = await PublishedReport.findOne({ projectId, user: userId }).lean();
    if (!record) {
      throw new PublishError(409, 'Choose who can see the report before publishing it.');
    }
    if (contentLength > cfg.maxBytes) {
      throw new PublishError(413, 'The site is larger than the publishing limit.');
    }
    await room(cfg, contentLength);
    return cfg;
  }

  async function room(cfg, bytes) {
    for (const sub of ['live', 'incoming', 'unpublished']) {
      fs.mkdirSync(path.join(cfg.dir, sub), { recursive: true });
    }
    const free = await freeBytes(cfg.dir);
    if (free - 2 * bytes < cfg.minFreeBytes) {
      throw new PublishError(
        507,
        'The OmicsBase server is short of disk space, so the report cannot be published now. ' +
          'Tell the OmicsBase team.',
      );
    }
  }

  /** Unpack the uploaded zip and put it in place of the published copy in one rename. */
  async function publish(userId, projectId, zipPath, excluded = []) {
    const cfg = config();
    const record = await PublishedReport.findOne({ projectId, user: userId });
    if (!record) {
      throw new PublishError(409, 'Choose who can see the report before publishing it.');
    }
    const stage = path.join(
      cfg.dir,
      'incoming',
      `${record.name}-${crypto.randomBytes(4).toString('hex')}`,
    );
    fs.mkdirSync(stage);
    try {
      const { bytes, files } = await unzip(zipPath, stage, cfg.maxBytes);
      if (!fs.existsSync(path.join(stage, 'index.html'))) {
        throw new PublishError(400, 'The site has no index.html. Render the report first.');
      }
      const now = new Date();
      preparePages(stage, { indexable: record.indexable, date: now });
      const target = live(cfg, record.name);
      const old = `${stage}-old`;
      if (fs.existsSync(target)) {
        fs.renameSync(target, old);
      }
      fs.renameSync(stage, target);
      fs.rmSync(old, { recursive: true, force: true });
      Object.assign(record, {
        bytes,
        files,
        excluded: Array.isArray(excluded) ? excluded.map(String).slice(0, MAX_ENTRIES) : [],
        publishedAt: now,
        unpublishedAt: null,
      });
      await record.save();
      cache.delete(record.name);
      const { name, visibility } = record;
      deps.onEvent?.('report.published', {
        report: projectId,
        userId,
        name,
        visibility,
        bytes,
        files,
      });
      return view(record.toObject());
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(zipPath, { force: true });
    }
  }

  /** The last version of the user's report, or null; `renderedAt` tells whether it is current. */
  async function lastVersion(userId, projectId) {
    config();
    await ownReport(userId, projectId);
    return snapshotView(await ReportSnapshot.findOne({ projectId, user: userId }).lean());
  }

  /** The last version and a pass that lets its author open it. */
  async function lastVersionPass(user, projectId) {
    const cfg = config();
    await ownReport(String(user.id), projectId);
    const record = await ReportSnapshot.findOne({ projectId, user: String(user.id) }).lean();
    if (!record) {
      return { snapshot: null, cookie: null };
    }
    return {
      snapshot: snapshotView(record),
      cookie: passCookie(record.name, signPass(cfg, record, String(user.id))),
    };
  }

  /** Where the copy of a site taken from a session is written first, and whether it fits. */
  async function snapshotUpload(userId, projectId, bytes) {
    const cfg = config();
    await ownReport(userId, projectId);
    if (bytes > cfg.maxBytes) {
      throw new PublishError(413, 'The site is larger than the publishing limit.');
    }
    await room(cfg, bytes);
    return path.join(cfg.dir, 'incoming', `${crypto.randomBytes(8).toString('hex')}.zip`);
  }

  /** Unpack a site taken from the report's session in place of its last version. */
  async function saveLastVersion(userId, projectId, zipPath, renderedAt) {
    const cfg = config();
    let record = await ReportSnapshot.findOne({ projectId, user: userId });
    if (!record) {
      record = new ReportSnapshot({
        projectId,
        user: userId,
        name: `${SNAPSHOT_PREFIX}${crypto.randomBytes(9).toString('hex')}`,
      });
    }
    const stage = path.join(
      cfg.dir,
      'incoming',
      `${record.name}-${crypto.randomBytes(4).toString('hex')}`,
    );
    fs.mkdirSync(stage);
    try {
      const { bytes, files } = await unzip(zipPath, stage, cfg.maxBytes);
      if (!fs.existsSync(path.join(stage, 'index.html'))) {
        throw new PublishError(400, 'The site has no index.html.');
      }
      const now = new Date();
      preparePages(stage, { indexable: false, date: now, published: false });
      const target = live(cfg, record.name);
      const old = `${stage}-old`;
      if (fs.existsSync(target)) {
        fs.renameSync(target, old);
      }
      fs.renameSync(stage, target);
      fs.rmSync(old, { recursive: true, force: true });
      Object.assign(record, { bytes, files, renderedAt: Number(renderedAt) || 0, takenAt: now });
      await record.save();
      cache.delete(record.name);
      return snapshotView(record.toObject());
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(zipPath, { force: true });
    }
  }

  async function unpublish(userId, projectId) {
    const cfg = config();
    await ownReport(userId, projectId);
    const record = await PublishedReport.findOne({ projectId, user: userId });
    if (!record) {
      throw new PublishError(404, 'The report is not published.');
    }
    const target = live(cfg, record.name);
    if (fs.existsSync(target)) {
      fs.mkdirSync(path.join(cfg.dir, 'unpublished'), { recursive: true });
      fs.renameSync(target, path.join(cfg.dir, 'unpublished', `${record.name}-${Date.now()}`));
    }
    const wasLive = view(record).live;
    record.unpublishedAt = new Date();
    record.passVersion += 1;
    await record.save();
    cache.delete(record.name);
    if (wasLive) {
      deps.onEvent?.('report.unpublished', { report: projectId, userId, name: record.name });
    }
    return view(record.toObject());
  }

  /** Caddy's forward_auth: may this request see the file? */
  async function check(uri, cookieHeader) {
    const cfg = config();
    const match = /^\/r\/([^/?#]+)(\/[^?#]*)?/.exec(String(uri || ''));
    const name = match?.[1];
    const record = name && NAME.test(name) ? await byName(name) : null;
    if (!record || !record.publishedAt) {
      return {
        status: 404,
        html: page('Report not found', 'There is no published report at this address.'),
      };
    }
    if (record.unpublishedAt) {
      return {
        status: 410,
        html: page('Report no longer published', 'This report is no longer published.'),
      };
    }
    if (
      record.visibility === 'public' ||
      passIsValid(cfg, record, cookieValue(cookieHeader, `obr_${name}`))
    ) {
      return { status: 204 };
    }
    const rest = (match[2] || '/').replace(/^\//, '');
    return {
      status: 302,
      location: `/reports/open/${name}${rest ? `?next=${encodeURIComponent(rest)}` : ''}`,
    };
  }

  /** A signed-in visitor asks for a pass to a private report. */
  async function pass(user, name) {
    const cfg = config();
    const record = NAME.test(name) ? await byName(name) : null;
    if (!record || !record.publishedAt || record.unpublishedAt) {
      throw new PublishError(404, 'There is no published report at this address.');
    }
    if (record.visibility === 'public') {
      return { record, token: null };
    }
    const email = String(user.email || '').toLowerCase();
    const allowed =
      record.user === String(user.id) ||
      record.signedIn ||
      (email && record.emails.includes(email));
    if (!allowed) {
      const owner = await deps.getUserById(record.user, 'name username');
      const err = new PublishError(403, 'Your account does not have access to this report.');
      err.owner = owner?.name || owner?.username || null;
      throw err;
    }
    return { record, token: signPass(cfg, record, String(user.id)) };
  }

  function passCookie(name, token) {
    return {
      name: `obr_${name}`,
      value: token,
      options: {
        path: `/r/${name}/`,
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        maxAge: PASS_HOURS * 3600 * 1000,
      },
    };
  }

  /** Delete unpublished copies after KEEP_UNPUBLISHED_DAYS. */
  function purgeUnpublished() {
    const cfg = settings(env);
    if (!cfg) {
      return 0;
    }
    const dir = path.join(cfg.dir, 'unpublished');
    const cutoff = Date.now() - KEEP_UNPUBLISHED_DAYS * 24 * 3600 * 1000;
    let removed = 0;
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const when = Number(entry.split('-').pop());
      if (when && when < cutoff) {
        fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
        removed += 1;
      }
    }
    // Uploads left behind by a restart in the middle of publishing.
    const incoming = path.join(cfg.dir, 'incoming');
    for (const entry of fs.existsSync(incoming) ? fs.readdirSync(incoming) : []) {
      const full = path.join(incoming, entry);
      if (fs.statSync(full).mtimeMs < Date.now() - 24 * 3600 * 1000) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
    if (removed) {
      logger.info(
        `[reports] deleted ${removed} unpublished report copies older than ${KEEP_UNPUBLISHED_DAYS} days`,
      );
    }
    return removed;
  }

  return {
    config,
    status,
    saveSettings,
    precheck,
    publish,
    unpublish,
    check,
    pass,
    passCookie,
    purgeUnpublished,
    lastVersion,
    lastVersionPass,
    snapshotUpload,
    saveLastVersion,
  };
}

module.exports = { createReportPublishing, PublishError, newName, settings };
