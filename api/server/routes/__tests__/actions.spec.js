const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'actions-callback-secret';

const mockGetAccessToken = jest.fn();
const mockFlow = { getFlowState: jest.fn(), completeFlow: jest.fn(), failFlow: jest.fn() };

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  validateOAuthCsrf: () => true,
  getAccessToken: (...args) => mockGetAccessToken(...args),
}));
jest.mock('~/server/middleware', () => ({ requireJwtAuth: (_req, _res, next) => next() }));
jest.mock('~/config', () => ({ getActionFlowStateManager: () => mockFlow }));
jest.mock('~/cache', () => ({ getLogStores: () => ({}) }));

const { getBasePath } = require('@librechat/api');

describe('GET /api/actions/:action_id/oauth/callback', () => {
  let mongoServer;
  let app;
  let User;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    ({ User } = require('~/db/models'));
    app = express();
    app.use('/api/actions', require('../actions'));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockFlow.getFlowState.mockResolvedValue({ metadata: { action_name: 'Calendar' } });
    mockGetAccessToken.mockResolvedValue({ access_token: 'token' });
  });

  const finish = (user) =>
    request(app)
      .get('/api/actions/action/oauth/callback')
      .query({
        code: 'code',
        state: jwt.sign({ action_id: 'action', user }, process.env.JWT_SECRET),
      });

  it('stores nothing for a switched-off account, and does again on its return', async () => {
    const user = await User.create({ email: 'away@example.com', deactivatedAt: new Date() });
    const id = user._id.toString();

    const refused = await finish(id);
    expect(refused.headers.location).toBe(`${getBasePath()}/oauth/error?error=callback_failed`);
    expect(mockFlow.failFlow).toHaveBeenCalledWith(`${id}:action`, 'oauth', expect.any(Error));
    expect(mockGetAccessToken).not.toHaveBeenCalled();
    expect(mockFlow.completeFlow).not.toHaveBeenCalled();

    await User.updateOne({ _id: id }, { $unset: { deactivatedAt: 1 } });
    const accepted = await finish(id);
    expect(accepted.headers.location).toBe(`${getBasePath()}/oauth/success?serverName=Calendar`);
    expect(mockFlow.completeFlow).toHaveBeenCalledTimes(1);
  });
});
