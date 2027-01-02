const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { loadAddon } = require('~/test/helpers/addon');

const OWNER = '64b000000000000000000001';
const REPORT = '64b0000000000000000000aa';

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: '64b000000000000000000001' };
    next();
  },
}));
jest.mock('~/models', () => ({
  getOwnedChatProject: async () => ({ name: 'Gut microbiome' }),
  getUserById: async (id) => ({ _id: id }),
}));

describe('the routes of reports tell an add-on', () => {
  const onEvent = jest.fn();
  let mongo;
  let dir;
  let app;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-events-'));
    process.env.OMICSBASE_PUBLISH_DIR = dir;
    process.env.ROIHU_ROUTER_URL = 'http://router';
    process.env.ROIHU_ROUTER_SECRET = 'router-secret';
    delete process.env.ROIHU_RELAY_URL;
    await loadAddon((ctx) => ctx.reports.onEvent(onEvent));
    /** The router, which takes every request and has no route yet. */
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, { method }) => ({
      status: method === 'POST' ? 201 : 200,
      text: async () => JSON.stringify({ routes: [] }),
    }));
    app = express();
    app.use(express.json());
    app.use('/api/roihu', require('../roihu'));
    app.use('/api/reports', require('../reports'));
  });

  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('of sessions and computers', async () => {
    const pairing = 'omicsbase-machine:lab';
    expect((await request(app).post('/api/roihu/attach/link').send({ pairing })).status).toBe(200);
    expect(onEvent.mock.calls).toEqual([['report.machine.linked', { userId: OWNER }]]);
  });

  it('of publishing', async () => {
    const response = await request(app)
      .put(`/api/reports/project/${REPORT}`)
      .send({ visibility: 'public' });
    expect(response.status).toBe(200);
    expect(onEvent.mock.calls).toEqual([
      [
        'report.access.changed',
        {
          report: REPORT,
          userId: OWNER,
          name: response.body.name,
          visibility: 'public',
          emails: [],
          signedIn: false,
        },
      ],
    ]);
  });
});
