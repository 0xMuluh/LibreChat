const express = require('express');
const request = require('supertest');

const mockPass = (_req, _res, next) => next();
const mockAgentController = jest.fn((_req, res) => res.sendStatus(202));
const mockChatCompletion = jest.fn((_req, res) => res.sendStatus(200));
const mockCreateResponse = jest.fn((_req, res) => res.sendStatus(200));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  admitAssistantRequest: mockPass,
  validateChatMessageIds: mockPass,
  createChatResumeContext: () => mockPass,
  createMessageFilterPii: () => mockPass,
  rejectSessionBudgetModeration: () => mockPass,
  generateCheckAccess: () => mockPass,
  createOpenIDTokenRefresh: () => mockPass,
  admitChatCompletionOutputProtection: mockPass,
  admitResponsesOutputProtection: mockPass,
  createStoredToolContinuation: () => mockPass,
  createAgentEventBindingHandlers: () => ({ register: mockPass, resolve: mockPass }),
  createAgentTriggerIngressHandlers: () => ({ enqueueEvent: mockPass, getEvent: mockPass }),
}));
jest.mock('~/server/middleware', () => ({
  moderateText: mockPass,
  validateConvoAccess: mockPass,
  buildEndpointOption: mockPass,
  canAccessAgentFromBody: () => mockPass,
  checkBan: mockPass,
  configMiddleware: mockPass,
  requireTermsAcceptance: mockPass,
  agentEventUserLimiter: mockPass,
}));
jest.mock('../middleware', () => ({
  preAuthTenantMiddleware: mockPass,
  requireRemoteAgentAuth: mockPass,
  checkRemoteAgentsFeature: mockPass,
  checkAgentPermission: mockPass,
  checkAgentTriggerPermission: mockPass,
}));
jest.mock('~/server/middleware/validate/subagentThreadTurn', () => mockPass);
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/server/services/Endpoints/agents', () => ({ initializeClient: jest.fn() }));
jest.mock('~/server/services/Endpoints/agents/title', () => jest.fn());
jest.mock('~/server/controllers/agents/request', () => mockAgentController);
jest.mock('~/server/controllers/agents/resume', () => jest.fn());
jest.mock('~/server/controllers/agents/openai', () => ({
  OpenAIChatCompletionController: mockChatCompletion,
  ListModelsController: jest.fn(),
  GetModelController: jest.fn(),
}));
jest.mock('~/server/controllers/agents/responses', () => ({
  createResponse: jest.fn(),
  getResponse: jest.fn(),
  listModels: jest.fn(),
}));
jest.mock('~/server/services/Responses', () => ({
  createBackgroundResponseHandlers: () => ({
    create: mockCreateResponse,
    cancel: jest.fn(),
    retrieve: jest.fn(),
  }),
  authenticateBackgroundResponses: (authenticate) => authenticate,
}));
jest.mock('~/server/services/Agents/triggers', () => ({
  enqueueAgentTrigger: jest.fn(),
  getAgentTriggerDeliveryStatus: jest.fn(),
}));
jest.mock('~/models', () => ({ getFiles: jest.fn(), getRoleByName: jest.fn() }));

/** What the stand-in add-on refuses; each test sets it and the next one starts clear. */
const refusals = { write: null, run: null };
const guard = jest.fn(({ kind }) =>
  refusals.write && kind === 'message.create'
    ? { allowed: false, reason: refusals.write }
    : { allowed: true },
);
const admission = jest.fn(() =>
  refusals.run ? { allowed: false, reason: refusals.run } : { allowed: true },
);

let app;

beforeAll(async () => {
  const { loadAddons } = require('@librechat/api');
  process.env.OMICSBASE_ADDONS = 'budgets';
  await loadAddons({
    app: express(),
    getAppConfig: jest.fn(),
    models: {},
    mongoose: {},
    recordAuditEntry: jest.fn(),
    requireJwtAuth: mockPass,
    load: () => ({
      register(ctx) {
        ctx.guards.beforeConversationWrite(guard);
        ctx.spend.beforeRun(admission);
      },
    }),
  });
  delete process.env.OMICSBASE_ADDONS;

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'user-1' };
    next();
  });
  app.use('/api/agents/chat', require('../chat'));
  app.use('/api/agents/v1/responses', require('../responses'));
  app.use('/api/agents/v1', require('../openai'));
});

afterEach(() => {
  refusals.write = null;
  refusals.run = null;
});

describe('agents chat: add-on write guard', () => {
  it('answers 423 to a turn into a refused conversation and starts no run', async () => {
    refusals.write = 'The note is signed off';

    await request(app)
      .post('/api/agents/chat')
      .send({ conversationId: 'signed', text: 'Change the plot' })
      .expect(423, { error: 'The note is signed off' });

    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        conversationId: 'signed',
        kind: 'message.create',
      }),
    );
    expect(admission).not.toHaveBeenCalled();
    expect(mockAgentController).not.toHaveBeenCalled();
  });

  it('does not ask about a new chat', async () => {
    refusals.write = 'The note is signed off';

    await request(app)
      .post('/api/agents/chat')
      .send({ conversationId: 'new', text: 'Hello' })
      .expect(202);

    expect(guard).not.toHaveBeenCalled();
    expect(mockAgentController).toHaveBeenCalledTimes(1);
  });
});

describe('add-on run admission', () => {
  it('ends a refused chat run with 402 and the reason', async () => {
    refusals.run = 'Group budget spent';

    await request(app)
      .post('/api/agents/chat/agents')
      .send({ conversationId: 'c1', model: 'gpt-4o', endpoint: 'agents', text: 'Hello' })
      .expect(402, { error: 'Group budget spent' });

    expect(admission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        conversationId: 'c1',
        model: 'gpt-4o',
        endpoint: 'agents',
      }),
    );
    expect(mockAgentController).not.toHaveBeenCalled();
  });

  it('lets an admitted chat run start', async () => {
    await request(app).post('/api/agents/chat').send({ text: 'Hello' }).expect(202);

    expect(admission).toHaveBeenCalledTimes(1);
    expect(mockAgentController).toHaveBeenCalledTimes(1);
  });

  it('ends a refused remote chat completion with 402', async () => {
    refusals.run = 'Group budget spent';

    await request(app)
      .post('/api/agents/v1/chat/completions')
      .send({ model: 'agent-1', messages: [{ role: 'user', content: 'Hello' }] })
      .expect(402, { error: 'Group budget spent' });

    expect(mockChatCompletion).not.toHaveBeenCalled();
  });

  it('ends a refused Responses request with 402', async () => {
    refusals.run = 'Group budget spent';

    await request(app)
      .post('/api/agents/v1/responses')
      .send({ model: 'agent-1', input: 'Hello' })
      .expect(402, { error: 'Group budget spent' });

    expect(mockCreateResponse).not.toHaveBeenCalled();
  });

  it('lets admitted remote requests through', async () => {
    await request(app)
      .post('/api/agents/v1/chat/completions')
      .send({ model: 'agent-1', messages: [{ role: 'user', content: 'Hello' }] })
      .expect(200);
    await request(app)
      .post('/api/agents/v1/responses')
      .send({ model: 'agent-1', input: 'Hello' })
      .expect(200);

    expect(admission).toHaveBeenCalledTimes(2);
  });
});
