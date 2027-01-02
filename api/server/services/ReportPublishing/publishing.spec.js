const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createReportPublishing, newName } = require('./index');
const { PublishedReport, ReportSnapshot } = require('./models');

const OWNER = '64b000000000000000000001';
const PROJECT = '64b0000000000000000000aa';

async function zipFile(dir, files) {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(files)) {
    zip.file(name, body);
  }
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.zip`);
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  return file;
}

describe('report publishing', () => {
  let mongo;
  let dir;
  let publishing;
  const onEvent = jest.fn();
  const env = () => ({
    OMICSBASE_PUBLISH_DIR: dir,
    JWT_SECRET: 'test',
    OMICSBASE_PUBLISH_MIN_FREE_BYTES: '1',
  });
  const SITE = {
    'index.html': '<html><head><title>A</title></head><body><p>Alpha</p></body></html>',
    'site_libs/q.js': 'var a=1;',
  };

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    await PublishedReport.deleteMany({});
    await ReportSnapshot.deleteMany({});
    onEvent.mockClear();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-publish-'));
    publishing = createReportPublishing(
      {
        getChatProject: async (user, id) =>
          user === OWNER && id === PROJECT ? { name: 'Gut microbiome: alpha' } : null,
        getUserById: async (id, fields) =>
          id === OWNER ? { _id: id, name: 'Ada Author', ...(fields ? {} : {}) } : null,
        onEvent,
      },
      env(),
    );
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function publishPublic() {
    const record = await publishing.saveSettings(OWNER, PROJECT, { visibility: 'public' });
    await publishing.precheck(OWNER, PROJECT, 1000);
    return publishing
      .publish(OWNER, PROJECT, await zipFile(dir, SITE), ['table.csv'])
      .then(() => record);
  }

  it('names a report after its title with a random suffix', () => {
    expect(newName('Gut microbiome: alpha')).toMatch(/^gut-microbiome-alpha-[a-z0-9]{6}$/);
    expect(newName('')).toMatch(/^report-[a-z0-9]{6}$/);
  });

  it('refuses a report that is not the caller’s', async () => {
    await expect(publishing.saveSettings('someone-else', PROJECT, {})).rejects.toMatchObject({
      status: 404,
    });
  });

  it('asks for the settings before taking a site', async () => {
    await expect(publishing.precheck(OWNER, PROJECT, 10)).rejects.toMatchObject({ status: 409 });
  });

  it('publishes a public site with the localStorage stand-in, robots tag and date line', async () => {
    const { name } = await publishPublic();
    const html = fs.readFileSync(path.join(dir, 'live', name, 'index.html'), 'utf8');
    expect(html).toMatch(/^<html><head><script>try\{window\.localStorage\}/);
    expect(html).toContain('data-omicsbase-robots');
    expect(html).toContain('Published from <a href="/">OmicsBase</a> on ');
    expect(await publishing.check(`/r/${name}/index.html`, '')).toEqual({ status: 204 });
    const { publication, maxBytes } = await publishing.status(OWNER, PROJECT);
    expect(publication).toMatchObject({ live: true, files: 2, excluded: ['table.csv'] });
    expect(maxBytes).toBe(5 * 1024 ** 3);
  });

  it('lets search engines in only when the author says so, without publishing again', async () => {
    const { name } = await publishPublic();
    await publishing.saveSettings(OWNER, PROJECT, { visibility: 'public', indexable: true });
    const html = fs.readFileSync(path.join(dir, 'live', name, 'index.html'), 'utf8');
    expect(html).not.toContain('data-omicsbase-robots');
    expect(html).toContain('window.localStorage');
  });

  it('sends visitors of a private report for a pass, and the pass ends when access narrows', async () => {
    const { name } = await publishPublic();
    await publishing.saveSettings(OWNER, PROJECT, {
      visibility: 'private',
      emails: ['Bea@Example.org'],
    });
    expect(await publishing.check(`/r/${name}/second.html`, '')).toEqual({
      status: 302,
      location: `/reports/open/${name}?next=second.html`,
    });
    await expect(
      publishing.pass({ id: 'x', email: 'eve@example.org' }, name),
    ).rejects.toMatchObject({
      status: 403,
      owner: 'Ada Author',
    });
    const { token } = await publishing.pass({ id: 'b', email: 'bea@example.org' }, name);
    const cookie = `other=1; obr_${name}=${token}`;
    expect(await publishing.check(`/r/${name}/index.html`, cookie)).toEqual({ status: 204 });
    expect((await publishing.check(`/r/other-name/index.html`, cookie)).status).toBe(404);
    await publishing.saveSettings(OWNER, PROJECT, { visibility: 'private', emails: [] });
    expect((await publishing.check(`/r/${name}/index.html`, cookie)).status).toBe(302);
  });

  it('answers 410 once unpublished and keeps the copy for later deletion', async () => {
    const { name } = await publishPublic();
    await publishing.unpublish(OWNER, PROJECT);
    expect((await publishing.check(`/r/${name}/`, '')).status).toBe(410);
    expect(fs.readdirSync(path.join(dir, 'unpublished'))).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'live', name))).toBe(false);
  });

  it('tells of who may see the report, of its publication and of its end, each once', async () => {
    const of = { report: PROJECT, userId: OWNER };
    const { name } = await publishPublic();
    const access = { visibility: 'private', emails: ['bo@example.org'], signedIn: true };
    await publishing.saveSettings(OWNER, PROJECT, access);
    await publishing.saveSettings(OWNER, PROJECT, access);
    await publishing.unpublish(OWNER, PROJECT);
    await publishing.unpublish(OWNER, PROJECT);
    expect(onEvent.mock.calls).toEqual([
      ['report.access.changed', { ...of, name, visibility: 'public', emails: [], signedIn: false }],
      [
        'report.published',
        { ...of, name, visibility: 'public', bytes: expect.any(Number), files: 2 },
      ],
      ['report.access.changed', { ...of, name, ...access }],
      ['report.unpublished', { ...of, name }],
    ]);
  });

  it('tells of nothing that was refused', async () => {
    await expect(publishing.saveSettings('someone-else', PROJECT, {})).rejects.toThrow();
    await expect(publishing.unpublish(OWNER, PROJECT)).rejects.toThrow();
    await publishing.saveSettings(OWNER, PROJECT, {});
    onEvent.mockClear();
    await publishing.precheck(OWNER, PROJECT, 10);
    const empty = await zipFile(dir, { 'page.html': 'x' });
    await expect(publishing.publish(OWNER, PROJECT, empty)).rejects.toThrow();
    await publishing.unpublish(OWNER, PROJECT);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('refuses files outside the site and sites over the limit', async () => {
    await publishing.saveSettings(OWNER, PROJECT, { visibility: 'public' });
    await publishing.precheck(OWNER, PROJECT, 10);
    const evil = await zipFile(dir, { 'index.html': 'x', '../escape.txt': 'x' });
    await expect(publishing.publish(OWNER, PROJECT, evil)).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(path.join(dir, 'escape.txt'))).toBe(false);

    const small = createReportPublishing(
      { getChatProject: async () => ({ name: 'x' }), getUserById: async () => ({}) },
      { ...env(), OMICSBASE_PUBLISH_MAX_BYTES: '20' },
    );
    const big = await zipFile(dir, { 'index.html': 'x'.repeat(100) });
    await expect(small.publish(OWNER, PROJECT, big)).rejects.toMatchObject({ status: 413 });
    await expect(small.precheck(OWNER, PROJECT, 100)).rejects.toMatchObject({ status: 413 });
  });

  it('keeps the last version of a report for its author only, without the published line', async () => {
    expect(await publishing.lastVersion(OWNER, PROJECT)).toBeNull();
    const upload = await publishing.snapshotUpload(OWNER, PROJECT, 100);
    fs.copyFileSync(await zipFile(dir, SITE), upload);
    const last = await publishing.saveLastVersion(OWNER, PROJECT, upload, 1700);
    expect(last).toMatchObject({
      url: expect.stringMatching(/^\/r\/last--[a-f0-9]{18}\/$/),
      renderedAt: 1700,
    });
    expect(await publishing.lastVersion(OWNER, PROJECT)).toEqual(last);
    const name = last.url.split('/')[2];
    const html = fs.readFileSync(path.join(dir, 'live', name, 'index.html'), 'utf8');
    expect(html).toContain('window.localStorage');
    expect(html).toContain('data-omicsbase-robots');
    expect(html).not.toContain('Published from');

    expect((await publishing.check(`/r/${name}/`, '')).status).toBe(302);
    await expect(
      publishing.pass({ id: 'b', email: 'bea@example.org' }, name),
    ).rejects.toMatchObject({ status: 403 });
    const { snapshot, cookie } = await publishing.lastVersionPass({ id: OWNER }, PROJECT);
    expect(snapshot).toEqual(last);
    expect(cookie).toMatchObject({ name: `obr_${name}`, options: { path: `/r/${name}/` } });
    expect(await publishing.check(`/r/${name}/`, `obr_${name}=${cookie.value}`)).toEqual({
      status: 204,
    });
    await expect(publishing.lastVersion('someone-else', PROJECT)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('replaces the last version in place when the report is rendered again', async () => {
    const first = await publishing.snapshotUpload(OWNER, PROJECT, 100);
    fs.copyFileSync(await zipFile(dir, SITE), first);
    const { url } = await publishing.saveLastVersion(OWNER, PROJECT, first, 1);
    const second = await publishing.snapshotUpload(OWNER, PROJECT, 100);
    fs.copyFileSync(await zipFile(dir, { 'index.html': '<p>Beta</p>' }), second);
    expect(await publishing.saveLastVersion(OWNER, PROJECT, second, 2)).toMatchObject({
      url,
      renderedAt: 2,
    });
    const html = fs.readFileSync(path.join(dir, 'live', url.split('/')[2], 'index.html'), 'utf8');
    expect(html).toContain('Beta');
    expect(fs.existsSync(path.join(dir, 'live', url.split('/')[2], 'site_libs'))).toBe(false);
  });

  it('is off when no publishing folder is configured', async () => {
    const off = createReportPublishing(
      { getChatProject: async () => ({}), getUserById: async () => ({}) },
      {},
    );
    await expect(off.status(OWNER, PROJECT)).rejects.toMatchObject({ status: 501 });
  });
});
