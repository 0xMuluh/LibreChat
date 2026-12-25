import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { EModelEndpoint, RetentionMode } from 'librechat-data-provider';
import type { AppConfig, IConversation, IMessage } from '~/types';
import { enableRetentionHolds } from './retentionHold';
import { createModels } from '~/models';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const user = 'user123';
const all = { retentionMode: RetentionMode.ALL, generalChatRetention: 2160 };
const ephemeral = { retentionMode: RetentionMode.EPHEMERAL };

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let Conversation: mongoose.Model<IConversation>;
let Message: mongoose.Model<IMessage>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  Message = mongoose.models.Message as mongoose.Model<IMessage>;
  methods = createMethods(mongoose);
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await Promise.all([Conversation.deleteMany({}), Message.deleteMany({})]);
});

const deadline = () => new Date(Date.now() + 60 * 60 * 1000);

/** A chat with one message, both already carrying a deadline. */
async function seed() {
  const conversationId = randomUUID();
  const expiredAt = deadline();
  await Conversation.create({ conversationId, user, endpoint: EModelEndpoint.agents, expiredAt });
  await Message.create({ conversationId, user, messageId: randomUUID(), text: 'hi', expiredAt });
  return conversationId;
}

const saveMessage = (conversationId: string, interfaceConfig: AppConfig['interfaceConfig']) =>
  methods.saveMessage(
    { userId: user, interfaceConfig },
    { conversationId, messageId: randomUUID(), text: 'next', isCreatedByUser: true },
  );

const stored = async (conversationId: string) => ({
  conversation: await Conversation.findOne({ conversationId })
    .select('expiredAt +retentionHeld')
    .lean(),
  messages: await Message.find({ conversationId }).select('expiredAt').lean(),
});

/** Runs first: the switch below stays on for the rest of the file. */
test('until an add-on is loaded, writes read no hold', async () => {
  const conversationId = await seed();
  await Conversation.updateOne({ conversationId }, { $set: { retentionHeld: true } });
  const exists = jest.spyOn(Conversation, 'exists');

  await saveMessage(conversationId, all);

  expect(exists).not.toHaveBeenCalledWith(expect.objectContaining({ retentionHeld: true }));
  const { messages } = await stored(conversationId);
  expect(messages.every((message) => message.expiredAt instanceof Date)).toBe(true);
  exists.mockRestore();
});

describe('with an add-on loaded', () => {
  beforeAll(() => enableRetentionHolds());

  test('a hold clears the deadlines of the chat and its messages and keeps updatedAt', async () => {
    const conversationId = await seed();
    const before = await Conversation.findOne({ conversationId }).lean();

    await methods.holdConversationRetention(conversationId, true);

    const { conversation, messages } = await stored(conversationId);
    expect(conversation?.retentionHeld).toBe(true);
    expect(conversation?.expiredAt).toBeUndefined();
    expect(messages.map((message) => message.expiredAt)).toEqual([undefined]);
    expect((await Conversation.findOne({ conversationId }).lean())?.updatedAt).toEqual(
      before?.updatedAt,
    );
  });

  test.each([
    ['all', all],
    ['ephemeral', ephemeral],
  ])('under %s, saves to a held chat set no deadline', async (_mode, interfaceConfig) => {
    const conversationId = await seed();
    await methods.holdConversationRetention(conversationId, true);

    await methods.saveConvo({ userId: user, interfaceConfig }, { conversationId, title: 'held' });
    await saveMessage(conversationId, interfaceConfig);

    const { conversation, messages } = await stored(conversationId);
    expect(conversation?.expiredAt ?? null).toBeNull();
    expect(messages).toHaveLength(2);
    expect(messages.every((message) => message.expiredAt == null)).toBe(true);
  });

  test('archiving every chat gives a held chat no deadline and the others theirs', async () => {
    const held = randomUUID();
    const open = randomUUID();
    await Conversation.create([
      { conversationId: held, user, endpoint: EModelEndpoint.openAI },
      { conversationId: open, user, endpoint: EModelEndpoint.openAI },
    ]);
    await methods.holdConversationRetention(held, true);

    const { archivedCount } = await methods.archiveAllConvos(user, all);

    expect(archivedCount).toBe(2);
    const rows = await Conversation.find({ user }).lean();
    const byId = Object.fromEntries(rows.map((row) => [row.conversationId, row]));
    expect(byId[held]).toMatchObject({ isArchived: true });
    expect(byId[held].expiredAt ?? null).toBeNull();
    expect(byId[open]).toMatchObject({ isArchived: true });
    expect(byId[open].expiredAt).toBeInstanceOf(Date);
  });

  /** The seeded message, written before the hold. */
  const seeded = async (conversationId: string) =>
    Message.findOne({ conversationId, text: 'hi' }).select('expiredAt').lean();

  test('under ephemeral, the write after a release dates the chat and every message', async () => {
    const conversationId = await seed();
    await Conversation.updateOne(
      { conversationId },
      { $set: { isTemporary: true, retentionAligned: true } },
    );
    await methods.holdConversationRetention(conversationId, true);

    await methods.holdConversationRetention(conversationId, false, ephemeral);
    await saveMessage(conversationId, ephemeral);

    const { conversation, messages } = await stored(conversationId);
    expect(conversation?.retentionHeld).toBeUndefined();
    expect(conversation?.expiredAt).toBeInstanceOf(Date);
    expect((await seeded(conversationId))?.expiredAt).toBeInstanceOf(Date);
    expect(messages).toHaveLength(2);
    expect(messages.every((message) => message.expiredAt instanceof Date)).toBe(true);
  });

  test('under all, a release dates the chat and every message left without one', async () => {
    const conversationId = await seed();
    await methods.holdConversationRetention(conversationId, true);
    await saveMessage(conversationId, all);

    await methods.holdConversationRetention(conversationId, false, all);
    await saveMessage(conversationId, all);

    const { conversation, messages } = await stored(conversationId);
    expect(conversation?.retentionHeld).toBeUndefined();
    expect(conversation?.expiredAt).toBeInstanceOf(Date);
    expect((await seeded(conversationId))?.expiredAt).toBeInstanceOf(Date);
    expect(messages).toHaveLength(3);
    expect(messages.every((message) => message.expiredAt instanceof Date)).toBe(true);
  });

  test('under all, a release tells the project of the chat when the chat now ends', async () => {
    const project = await methods.createChatProject(user, { name: 'Report' });
    const projectId = String(project._id);
    const conversationId = randomUUID();
    await Conversation.create({
      conversationId,
      user,
      endpoint: EModelEndpoint.agents,
      isTemporary: false,
      chatProjectId: projectId,
    });
    await methods.holdConversationRetention(conversationId, true);

    await methods.holdConversationRetention(conversationId, false, all);

    const { conversation } = await stored(conversationId);
    const row = await mongoose.models.ChatProject.findById(projectId)
      .select('+nextConversationExpiryAt')
      .lean();
    expect(conversation?.expiredAt).toBeInstanceOf(Date);
    expect(row?.nextConversationExpiryAt).toEqual(conversation?.expiredAt);
  });
});
