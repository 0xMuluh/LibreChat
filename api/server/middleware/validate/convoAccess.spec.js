const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ViolationTypes } = require('librechat-data-provider');

const mockCache = {
  get: jest.fn(),
  set: jest.fn(),
};

jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => mockCache),
  logViolation: jest.fn(),
}));

jest.mock('~/server/middleware/denyRequest', () => jest.fn(async () => undefined));

const denyRequest = require('~/server/middleware/denyRequest');
const { Conversation } = require('~/db/models');
const { NoteCell } = require('~/server/services/NoteCells/models');
const validateConvoAccess = require('./convoAccess');

const OWNER_ID = new mongoose.Types.ObjectId().toString();
const OTHER_ID = new mongoose.Types.ObjectId().toString();
const CONVERSATION_ID = 'conversation-under-test';
const NEW_ID = '0b6f3c1e-7a52-4d0e-9a4b-2f1f5f0c8e11';

function createRequest(userId, conversationId) {
  return {
    user: { id: userId },
    body: { conversationId, text: 'hello' },
  };
}

describe('validateConvoAccess', () => {
  let mongoServer;
  let res;
  let next;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Conversation.create({
      conversationId: CONVERSATION_ID,
      user: OWNER_ID,
      endpoint: 'agents',
      title: 'Owned conversation',
      files: ['file-1', 'file-2'],
      isTemporary: true,
      expiredAt: new Date('2030-01-01T00:00:00.000Z'),
      messages: Array.from({ length: 50 }, () => new mongoose.Types.ObjectId()),
    });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(() => {
    mockCache.get.mockReset().mockResolvedValue(undefined);
    mockCache.set.mockReset().mockResolvedValue(true);
    denyRequest.mockClear();
    res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    next = jest.fn();
  });

  it('stashes the full conversation document for downstream readers when access is granted', async () => {
    const req = createRequest(OWNER_ID, CONVERSATION_ID);

    await validateConvoAccess(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(denyRequest).not.toHaveBeenCalled();
    expect(req.resolvedConversation).toMatchObject({
      conversationId: CONVERSATION_ID,
      user: OWNER_ID,
      title: 'Owned conversation',
      files: ['file-1', 'file-2'],
    });
    expect(req.resolvedConversation).not.toHaveProperty('messages');
  });

  it('reads the turn context anchor with the conversation only for chat with stableContext on', async () => {
    await Conversation.updateOne(
      { conversationId: CONVERSATION_ID },
      { $set: { contextAnchor: [{ key: 'project', value: 'Anchored.' }] } },
      { strict: false },
    );
    const off = createRequest(OWNER_ID, CONVERSATION_ID);
    await validateConvoAccess.validateChatConvoAccess(off, res, next);
    expect(off.resolvedConversation).not.toHaveProperty('contextAnchor');

    const config = { endpoints: { agents: { promptCache: { stableContext: true } } } };
    const other = createRequest(OWNER_ID, CONVERSATION_ID);
    other.config = config;
    await validateConvoAccess(other, res, next);
    expect(other.resolvedConversation).not.toHaveProperty('contextAnchor');

    const on = createRequest(OWNER_ID, CONVERSATION_ID);
    on.config = config;
    await validateConvoAccess.validateChatConvoAccess(on, res, next);
    expect(on.resolvedConversation.contextAnchor).toEqual([
      expect.objectContaining({ key: 'project', value: 'Anchored.' }),
    ]);
  });

  it('stashes null when the conversation does not exist so later readers skip their own lookup', async () => {
    const req = createRequest(OWNER_ID, NEW_ID);

    await validateConvoAccess(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(Object.prototype.hasOwnProperty.call(req, 'resolvedConversation')).toBe(true);
    expect(req.resolvedConversation).toBeNull();
  });

  it("denies another user's conversation without exposing the document on the request", async () => {
    const req = createRequest(OTHER_ID, CONVERSATION_ID);

    await validateConvoAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(denyRequest).toHaveBeenCalledWith(
      req,
      res,
      expect.objectContaining({ type: ViolationTypes.CONVO_ACCESS }),
      false,
    );
    expect(Object.prototype.hasOwnProperty.call(req, 'resolvedConversation')).toBe(false);
  });

  it.each(['users', NEW_ID.toUpperCase()])('does not make a new conversation %s', async (id) => {
    const req = createRequest(OWNER_ID, id);

    await validateConvoAccess(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid conversation id' });
  });

  it("does not make a new conversation of somebody else's expired note", async () => {
    await NoteCell.create({ conversationId: NEW_ID, user: OWNER_ID });

    const theirs = createRequest(OTHER_ID, NEW_ID);
    await validateConvoAccess(theirs, res, next);
    const override = { ...createRequest(OTHER_ID, 'new') };
    override.body.overrideConvoId = `${NEW_ID}__0`;
    await validateConvoAccess(override, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status.mock.calls).toEqual([[404], [404]]);

    await validateConvoAccess(createRequest(OWNER_ID, NEW_ID), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    await NoteCell.deleteMany({});
  });

  describe('the conversation an override names', () => {
    const send = async (userId, conversationId, overrideConvoId) => {
      const req = createRequest(userId, conversationId);
      req.body.overrideConvoId = overrideConvoId;
      await validateConvoAccess(req, res, next);
      return req;
    };

    it.each([
      ['a new conversation', () => 'new'],
      ['no conversation', () => undefined],
      ['a conversation whose access is cached', () => NEW_ID],
    ])("is refused when it is another user's, sent with %s", async (_label, source) => {
      mockCache.get.mockResolvedValue('authorized');

      const req = await send(OTHER_ID, source(), `${CONVERSATION_ID}__0`);

      expect(next).not.toHaveBeenCalled();
      expect(denyRequest).toHaveBeenCalledWith(
        req,
        res,
        expect.objectContaining({ type: ViolationTypes.CONVO_ACCESS }),
        false,
      );
    });

    it("is accepted when it is the user's own or a new one", async () => {
      await send(OWNER_ID, 'new', `${CONVERSATION_ID}__0`);
      await send(OWNER_ID, 'new', NEW_ID);

      expect(next).toHaveBeenCalledTimes(2);
      expect(denyRequest).not.toHaveBeenCalled();
    });

    it.each(['users', '__0', 'new__0', NEW_ID.toUpperCase()])(
      'is refused as a new note named %s',
      async (override) => {
        await send(OWNER_ID, 'new', override);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
      },
    );
  });

  it('does not wait for the access marker to be written before continuing', async () => {
    mockCache.set.mockImplementation(() => new Promise(() => undefined));
    const req = createRequest(OWNER_ID, CONVERSATION_ID);

    await validateConvoAccess(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(mockCache.set).toHaveBeenCalledWith(
      expect.stringContaining(`${OWNER_ID}:${CONVERSATION_ID}`),
      'authorized',
      expect.any(Number),
    );
  });

  it('skips the database entirely when access is already cached', async () => {
    mockCache.get.mockResolvedValue('authorized');
    const findOne = jest.spyOn(Conversation, 'findOne');
    const req = createRequest(OWNER_ID, CONVERSATION_ID);

    await validateConvoAccess(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(findOne).not.toHaveBeenCalled();
    expect(Object.prototype.hasOwnProperty.call(req, 'resolvedConversation')).toBe(false);
    expect(require('~/cache').getLogStores).toHaveBeenCalledWith(ViolationTypes.CONVO_ACCESS);
    findOne.mockRestore();
  });

  it('resolves stored retention on an authorization cache hit despite a forged flag', async () => {
    mockCache.get.mockResolvedValue('authorized');
    const findOne = jest.spyOn(Conversation, 'findOne');
    const req = createRequest(OWNER_ID, CONVERSATION_ID);
    req.body.isTemporary = false;
    req.config = { interfaceConfig: { retentionMode: 'all', generalChatRetention: 2160 } };
    await validateConvoAccess(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.resolvedConversation).toMatchObject({
      isTemporary: true,
      expiredAt: new Date('2030-01-01T00:00:00.000Z'),
    });
    expect(findOne).toHaveBeenCalledTimes(1);
    findOne.mockRestore();
  });

  it.each([undefined, 'new'])(
    'marks a known-new conversation %s resolved without reading',
    async (conversationId) => {
      const findOne = jest.spyOn(Conversation, 'findOne');
      const req = createRequest(OWNER_ID, conversationId);
      req.config = { interfaceConfig: { retentionMode: 'all', generalChatRetention: 2160 } };
      await validateConvoAccess(req, res, next);
      expect(req.resolvedConversation).toBeNull();
      expect(next).toHaveBeenCalledTimes(1);
      expect(findOne).not.toHaveBeenCalled();
      findOne.mockRestore();
    },
  );
});
