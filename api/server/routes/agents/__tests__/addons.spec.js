const express = require('express');
const request = require('supertest');
const { setTurn } = require('../../../../test/helpers/turn');

const mockPass = (_req, _res, next) => next();
const mockAgentController = jest.fn((_req, res) => res.sendStatus(202));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  admitAssistantRequest: mockPass,
  validateChatMessageIds: mockPass,
  createChatResumeContext: () => mockPass,
  createMessageFilterPii: () => mockPass,
  rejectSessionBudgetModeration: () => mockPass,
  generateCheckAccess: () => mockPass,
  createOpenIDTokenRefresh: () => mockPass,
  createQueuedSessionMiddleware: () => mockPass,
}));
jest.mock('~/server/middleware', () => ({
  moderateText: mockPass,
  validateChatConvoAccess: mockPass,
  buildEndpointOption: (req, _res, next) => {
    req.body.endpointOption = {
      agent: Promise.resolve({ id: req.body.agent_id, model: 'gpt-4o' }),
    };
    next();
  },
  canAccessAgentFromBody: () => mockPass,
}));
jest.mock('~/server/middleware/validate/subagentThreadTurn', () =>
  jest.requireActual('@librechat/api').createSubagentThreadTurnGuard({
    getConvo: async () => null,
    store: { isThreadActiveForOwner: () => false },
  }),
);
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/server/services/BackgroundSignIn', () => ({
  attach: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/Agents/host', () => ({ runSignIn: { client: jest.fn() } }));
jest.mock('~/server/services/Endpoints/agents', () => ({ initializeClient: jest.fn() }));
jest.mock('~/server/services/MCP', () => ({ getAccessibleMCPServers: jest.fn() }));
jest.mock('~/server/services/Agents/balance', () => ({
  admitResume: ({ resume }) => resume,
}));
jest.mock('~/server/services/Endpoints/agents/title', () => jest.fn());
jest.mock('~/server/controllers/agents/request', () => mockAgentController);
jest.mock('~/server/controllers/agents/resume', () => jest.fn());
jest.mock('~/models', () => ({ getFiles: jest.fn(), getRoleByName: jest.fn() }));

/** What the stand-in add-on refuses; each test sets it and the next one starts clear. */
const refusals = { write: null, run: null, fail: false, events: false };
const guard = jest.fn(({ kind }) =>
  refusals.write && kind === 'message.create'
    ? { allowed: false, reason: refusals.write }
    : { allowed: true },
);
const admission = jest.fn(() => {
  if (refusals.fail) {
    throw new Error('budget store unreachable');
  }
  return refusals.run ? { allowed: false, reason: refusals.run } : { allowed: true };
});
const recordAuditEntry = jest.fn();
const noteEvents = [];

let app;

beforeAll(async () => {
  const { loadAddons } = require('@librechat/api');
  process.env.OMICSBASE_ADDONS = 'budgets';
  await loadAddons({
    app: express(),
    getAppConfig: jest.fn(),
    models: {},
    mongoose: {},
    recordAuditEntry,
    requireJwtAuth: mockPass,
    load: () => ({
      register(ctx) {
        ctx.guards.beforeConversationWrite(guard);
        ctx.spend.beforeRun(admission);
        ctx.notes.onEvent((event, payload) => {
          if (refusals.events) {
            throw new Error('event stream closed');
          }
          noteEvents.push({ event, payload });
        });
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
});

afterEach(() => {
  refusals.write = null;
  refusals.run = null;
  refusals.fail = false;
  refusals.events = false;
  noteEvents.length = 0;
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

  it('asks about the conversation the turn is saved in, not the one it is sent with', async () => {
    refusals.write = 'The note is signed off';

    await request(app)
      .post('/api/agents/chat')
      .send({ conversationId: 'new', overrideConvoId: 'signed__0', text: 'Change the plot' })
      .expect(423, { error: 'The note is signed off' });

    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'signed' }));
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
  it("ends a refused chat run with 402 and the reason, naming the agent's model", async () => {
    refusals.run = 'Group budget spent';

    await request(app)
      .post('/api/agents/chat/agents')
      .send({ conversationId: 'c1', agent_id: 'agent_1', endpoint: 'agents', text: 'Hello' })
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

  it('refuses a chat run when the budgets admission throws, and audits it', async () => {
    refusals.fail = true;

    const res = await request(app)
      .post('/api/agents/chat/agents')
      .send({ conversationId: 'c1', agent_id: 'agent_1', endpoint: 'agents', text: 'Hello' })
      .expect(402);

    expect(res.body.error).toMatch(/could not be checked/);
    expect(mockAgentController).not.toHaveBeenCalled();
    expect(recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'addon.failed',
        outcome: 'denied',
        target: { type: 'note', id: 'c1' },
        metadata: expect.objectContaining({ addon: 'budgets', hook: 'spend.beforeRun' }),
      }),
    );
  });

  it.each(['/fixed/dispatch', '/resume'])(
    'refuses a run on %s when the admission throws',
    async (route) => {
      const ResumeController = require('~/server/controllers/agents/resume');
      refusals.fail = true;

      const res = await request(app)
        .post(`/api/agents/chat${route}`)
        .send({ conversationId: 'c1', agent_id: 'agent_1', endpoint: 'agents', text: 'Hello' })
        .expect(402);

      expect(res.body.error).toMatch(/could not be checked/);
      expect(mockAgentController).not.toHaveBeenCalled();
      expect(ResumeController).not.toHaveBeenCalled();
    },
  );

  it('a note event handler that throws does not stop the run', async () => {
    const { emitNoteEvent } = require('@librechat/api');
    refusals.events = true;
    mockAgentController.mockImplementationOnce((_req, res) => {
      emitNoteEvent('note.cell.created', {
        conversationId: 'c1',
        userId: 'user-1',
        cellId: 'x',
        language: 'r',
      });
      res.sendStatus(202);
    });

    await request(app).post('/api/agents/chat').send({ text: 'Hello' }).expect(202);

    expect(mockAgentController).toHaveBeenCalledTimes(1);
    expect(noteEvents).toHaveLength(0);
    expect(recordAuditEntry).not.toHaveBeenCalled();
  });

  it('lets an admitted chat run start', async () => {
    await request(app).post('/api/agents/chat').send({ text: 'Hello' }).expect(202);

    expect(admission).toHaveBeenCalledTimes(1);
    expect(mockAgentController).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['without a client request id', { conversationId: 'new' }],
    ['with a client request id', { clientRequestId: 'submit-1' }],
  ])('asks about a new chat %s with the id its run then uses', async (_case, body) => {
    const { getRunConversationId } = require('@librechat/api');
    let runConversationId;
    mockAgentController.mockImplementationOnce((req, res) => {
      runConversationId = getRunConversationId(req);
      res.sendStatus(202);
    });

    await request(app)
      .post('/api/agents/chat')
      .send({ ...body, text: 'Hello' })
      .expect(202);

    const [[{ conversationId }]] = admission.mock.calls;
    expect(conversationId).toEqual(expect.any(String));
    expect(conversationId).not.toBe('new');
    expect(runConversationId).toBe(conversationId);
  });
});

describe('runs a trigger started', () => {
  const schedule = {
    version: 1,
    deliveryId: 'sched:s1:2026-12-15T10:00:00-000Z',
    event: {
      id: 'sched:s1:2026-12-15T10:00:00-000Z',
      type: 'schedule.occurrence',
      occurredAt: 1_797_328_800_000,
      source: { id: 's1', type: 'schedule' },
    },
  };

  /** The chat route as the trigger host reaches it: the request is marked as its own. */
  function triggerApp() {
    const triggered = express();
    triggered.use(express.json());
    triggered.use((req, _res, next) => {
      req.user = { id: 'user-1' };
      setTurn(req, { triggered: req.get('x-test-trigger') === '1' });
      next();
    });
    triggered.use('/api/agents/chat', require('../chat'));
    return triggered;
  }

  it("hands the schedule to admission and to the note events of the run's cells", async () => {
    const { emitNoteEvent } = require('@librechat/api');
    mockAgentController.mockImplementationOnce(async (_req, res) => {
      await Promise.resolve();
      emitNoteEvent('note.cell.executed', {
        conversationId: 'c1',
        userId: 'user-1',
        cellId: 'cell-1',
        executionId: 'run-1',
        language: 'r',
      });
      res.sendStatus(202);
    });

    await request(triggerApp())
      .post('/api/agents/chat/agents')
      .set('x-test-trigger', '1')
      .send({
        agent_id: 'agent_1',
        endpoint: 'agents',
        text: 'Report',
        clientRequestId: schedule.deliveryId,
        agentTrigger: schedule,
      })
      .expect(202);

    const trigger = {
      mode: 'fire',
      source: { type: 'schedule', id: 's1' },
      event: { type: 'schedule.occurrence', id: schedule.event.id },
      deliveryId: schedule.deliveryId,
    };
    expect(admission).toHaveBeenCalledWith(expect.objectContaining({ trigger }));
    expect(noteEvents).toEqual([
      {
        event: 'note.cell.executed',
        payload: expect.objectContaining({ cellId: 'cell-1', trigger }),
      },
    ]);
  });

  it("gives a turn reporting a schedule's work that schedule, write guard too", async () => {
    const began = { id: 'e0', type: 'schedule.occurrence', occurredAt: 1 };
    await request(triggerApp())
      .post('/api/agents/chat/agents')
      .set('x-test-trigger', '1')
      .send({
        agent_id: 'agent_1',
        endpoint: 'agents',
        conversationId: 'c1',
        clientRequestId: 'k9',
        agentEvent: {
          id: 'e9',
          type: 'subagent.completion',
          occurredAt: 2,
          source: { type: 'internal', id: 'task-1' },
        },
        agentCompletion: {
          version: 1,
          sourceId: 'task-1',
          trigger: {
            subject: { kind: 'schedule', id: 's1' },
            origin: { agentId: 'agent_1', delivery: { key: 'k0', event: began } },
          },
        },
      })
      .expect(202);

    const trigger = expect.objectContaining({
      mode: 'continue',
      source: { type: 'schedule', id: 's1' },
      origin: { event: { type: 'schedule.occurrence', id: 'e0' } },
    });
    expect(admission).toHaveBeenCalledWith(expect.objectContaining({ trigger }));
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'c1', trigger }));
  });

  it('admits a paused scheduled run again when its owner resumes it', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const getJob = jest.spyOn(GenerationJobManager, 'getJob').mockResolvedValue({
      metadata: {
        userId: 'user-1',
        scheduleId: 's1',
        agent_id: 'agent_1',
        trigger: {
          subject: { kind: 'schedule', id: 's1' },
          delivery: { key: 'k0', event: { id: 'e0', type: 'schedule.occurrence', occurredAt: 1 } },
        },
      },
    });
    refusals.run = 'The group has used its monthly budget.';
    try {
      const res = await request(triggerApp())
        .post('/api/agents/chat/resume')
        .send({ agent_id: 'agent_1', endpoint: 'agents', conversationId: 'c1' })
        .expect(402);
      expect(res.body.error).toBe('The group has used its monthly budget.');
    } finally {
      getJob.mockRestore();
    }
    expect(admission).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'c1',
        trigger: expect.objectContaining({
          source: { type: 'schedule', id: 's1' },
          resumed: true,
        }),
      }),
    );
  });

  it("gives a person's queued turn, which the trigger host delivers, no trigger", async () => {
    const { emitNoteEvent } = require('@librechat/api');
    mockAgentController.mockImplementationOnce(async (_req, res) => {
      emitNoteEvent('note.cell.executed', { conversationId: 'c1', userId: 'user-1', cellId: 'c' });
      res.sendStatus(202);
    });
    await request(triggerApp())
      .post('/api/agents/chat/agents')
      .set('x-test-trigger', '1')
      .send({
        agent_id: 'agent_1',
        endpoint: 'agents',
        conversationId: 'c1',
        clientRequestId: 'k4',
        agentEvent: {
          id: 'q1',
          type: 'queued_turn',
          occurredAt: 2,
          source: { type: 'internal', id: 'queued' },
        },
      })
      .expect(202);

    expect(admission.mock.calls[0][0].trigger).toBeUndefined();
    expect(noteEvents[0].payload.trigger).toBeUndefined();
  });

  it('gives a person who copies the trigger fields into their request no trigger', async () => {
    await request(triggerApp())
      .post('/api/agents/chat/agents')
      .send({ agent_id: 'agent_1', endpoint: 'agents', text: 'Report', agentTrigger: schedule })
      .expect(202);

    expect(admission.mock.calls[0][0].trigger).toBeUndefined();
  });
});
