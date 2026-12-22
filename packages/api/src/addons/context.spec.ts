/**
 * `ctx.spend.recordUsage` and `ctx.groups.membersChanged` with the core's own methods on an
 * in-memory MongoDB.
 */
import mongoose from 'mongoose';
import { PrincipalType } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  logger,
  tokenValues,
  createModels,
  createMethods,
  tenantStorage,
  cacheTokenValues,
} from '@librechat/data-schemas';
import type { AllMethods, AppConfig, ITransaction } from '@librechat/data-schemas';
import type { AddonContext, AddonCore } from './loader';
import type { UsageEntry } from './usage';
import { matchModelName, findMatchingPattern } from '~/utils/tokens';
import { hooks, notifyTransaction } from './registry';
import { estimateImpacts } from '~/agents/impacts';
import { createAddonContext } from './loader';

let mongoServer: MongoMemoryServer;
let methods: AllMethods;
let appConfig: Partial<AppConfig>;
const principalsCache = new Map<string, unknown>();

/** The context of a loaded add-on, over the core's methods except those given. */
function open(overrides: Partial<AddonCore> = {}): AddonContext {
  const { ctx, commit } = createAddonContext('budgets', {
    ...methods,
    mongoose,
    models: mongoose.models,
    getAppConfig: async () => appConfig as AppConfig,
    ...overrides,
  } as AddonCore);
  commit();
  return ctx;
}

async function createUser(fields: { tenantId?: string } = {}): Promise<string> {
  const user = await mongoose.models.User.create({
    email: `${new mongoose.Types.ObjectId()}@example.com`,
    provider: 'local',
    role: 'USER',
    ...fields,
  });
  return user._id.toString();
}

const entryOf = (userId: string, entry: Partial<UsageEntry> = {}): UsageEntry => ({
  userId,
  conversationId: 'report:65f000000000000000000001/claude-opus-5',
  model: 'claude-opus-5',
  endpoint: 'anthropic',
  usage: { input: 10, write: 300, write1h: 100, read: 4000, output: 50 },
  context: 'reports',
  ...entry,
});

/** The user's transactions, the prompt's before the completion's. */
const transactionsOf = (user: string) =>
  mongoose.models.Transaction.find({ user }).sort({ tokenType: -1 }).lean<ITransaction[]>();

const balanceOf = async (user: string) =>
  (await mongoose.models.Balance.findOne({ user }).lean<{ tokenCredits: number }>())?.tokenCredits;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose, {
    matchModelName: (model) => matchModelName(model),
    findMatchingPattern: (model, values) => findMatchingPattern(model, values) ?? undefined,
    getCache: () => ({
      get: async (key) => principalsCache.get(key),
      set: async (key, value) => principalsCache.set(key, value),
      delete: async (key) => principalsCache.delete(key),
    }),
    onTransaction: notifyTransaction,
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(() => {
  appConfig = {};
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
});

afterEach(() => {
  hooks.transactionListeners.length = 0;
});

describe('spend.recordUsage', () => {
  const ratesOf = (model: string) => ({ ...tokenValues[model], ...cacheTokenValues[model] });
  const opus = ratesOf('claude-opus-5');
  const gpt56 = ratesOf('gpt-5.6');
  const gpt5 = ratesOf('gpt-5');
  const flash = ratesOf('gemini-3.8-flash');
  const openAIUsage = { input: 100, write: 300, write12h: 200, read: 600, output: 70 };

  it.each([
    {
      name: '1-hour cache writes at twice the input rate',
      endpoint: 'anthropic',
      model: 'claude-opus-5',
      usage: { input: 10, write: 300, write1h: 100, read: 4000, output: 50 },
      prompt: 10 * opus.prompt + 200 * opus.write + 100 * 2 * opus.prompt + 4000 * opus.read,
      completion: 50 * opus.completion,
    },
    {
      name: '12-hour cache writes at their own rate',
      endpoint: 'openAI',
      model: 'gpt-5.6',
      usage: openAIUsage,
      prompt: 100 * gpt56.prompt + 100 * gpt56.write + 200 * gpt56.write12h! + 600 * gpt56.read,
      completion: 70 * gpt56.completion,
    },
    {
      name: '12-hour cache writes at the write rate of a model without a rate for them',
      endpoint: 'openAI',
      model: 'gpt-5',
      usage: openAIUsage,
      prompt: 100 * gpt5.prompt + 300 * gpt5.write + 600 * gpt5.read,
      completion: 70 * gpt5.completion,
    },
    {
      name: 'cache reads beside the input',
      endpoint: 'google',
      model: 'gemini-3.8-flash',
      usage: { input: 25, write: 0, read: 80, output: 50 },
      prompt: 25 * flash.prompt + 80 * flash.read,
      completion: 50 * flash.completion,
    },
  ])('$endpoint, $model: prices $name', async ({ endpoint, model, usage, prompt, completion }) => {
    const user = await createUser();
    const conversationId = `report:65f000000000000000000001/${model}`;
    const ctx = open();
    const listener = jest.fn();
    ctx.spend.afterTransaction(listener);

    await ctx.spend.recordUsage(entryOf(user, { conversationId, model, endpoint, usage }));

    const { input, write, read, output } = usage;
    const shared = { conversationId, model, context: 'reports' };
    const rows = [
      expect.objectContaining({
        ...shared,
        tokenType: 'prompt',
        inputTokens: -input,
        readTokens: -read,
        rawAmount: -(input + write + read),
        tokenValue: -prompt,
      }),
      expect.objectContaining({
        ...shared,
        tokenType: 'completion',
        rawAmount: -output,
        tokenValue: -completion,
      }),
    ];
    expect(await transactionsOf(user)).toEqual(rows);
    expect(listener.mock.calls.map(([transaction]) => transaction.toObject())).toEqual(rows);
  });

  it('debits the balance when balances are on', async () => {
    appConfig = { balance: { enabled: true } };
    const user = await createUser();
    await mongoose.models.Balance.create({ user, tokenCredits: 10000 });

    await open().spend.recordUsage(entryOf(user));

    const [prompt, completion] = await transactionsOf(user);
    expect(await balanceOf(user)).toBe(10000 + prompt.tokenValue! + completion.tokenValue!);
  });

  it('logs a failed debit and does not reject, because the transactions are written', async () => {
    appConfig = { balance: { enabled: true } };
    const user = await createUser();
    const updateBalance = jest.fn(async () => {
      throw new Error('balance store unreachable');
    });

    await open({ updateBalance }).spend.recordUsage(entryOf(user));

    expect(updateBalance).toHaveBeenCalledTimes(1);
    expect(await transactionsOf(user)).toHaveLength(2);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(user),
      expect.objectContaining({ message: 'balance store unreachable' }),
    );
  });

  describe('rejects and writes nothing', () => {
    const usage = { input: 1, write: 0, read: 0, output: 1 };

    async function refusal(entry: Partial<UsageEntry>, user?: string) {
      const userId = user ?? (await createUser());
      const ctx = open();
      const listener = jest.fn();
      ctx.spend.afterTransaction(listener);
      const error = await ctx.spend.recordUsage(entryOf(userId, entry)).then(
        () => null,
        (reason: Error) => reason.message,
      );
      return { error, rows: await transactionsOf(userId), told: listener.mock.calls };
    }

    const refusedWith = (error: string) => ({
      error: expect.stringContaining(error),
      rows: [],
      told: [],
    });

    it.each(['Mistral', 'bedrock', 'toString'])('for the endpoint %s', async (endpoint) => {
      expect(await refusal({ endpoint })).toEqual(refusedWith('anthropic, openAI, google'));
    });

    it.each([
      ['NaN', { ...usage, output: NaN }],
      ['an infinite count', { ...usage, input: Infinity }],
      ['a count too large to price', { ...usage, input: 1e308 }],
      ['a fraction', { ...usage, output: 0.5 }],
      ['a negative count', { ...usage, read: -1 }],
      ['a negative part of the writes', { ...usage, write1h: -1 }],
      ['a missing count', { input: 1, write: 0, read: 0 } as UsageEntry['usage']],
    ])('for %s', async (_name, invalid) => {
      expect(await refusal({ usage: invalid })).toEqual(refusedWith('Token counts'));
    });

    it.each([
      ['a missing model', { model: undefined }],
      ['an empty model', { model: '' }],
      ['a query in place of the user id', { userId: { $ne: null } as unknown as string }],
    ])('for %s', async (_name, invalid) => {
      expect(await refusal(invalid)).toEqual(refusedWith('userId and a model'));
    });

    it('for an unknown user', async () => {
      const unknown = new mongoose.Types.ObjectId().toString();
      expect(await refusal({}, unknown)).toEqual(refusedWith(`no user ${unknown}`));
    });

    it('when transactions are turned off', async () => {
      appConfig = { transactions: { enabled: false } };
      expect(await refusal({})).toEqual(refusedWith('turned off'));
    });

    it('when the insert fails', async () => {
      jest
        .spyOn(mongoose.models.Transaction, 'insertMany')
        .mockRejectedValueOnce(new Error('disk full'));
      expect(await refusal({})).toEqual(refusedWith('disk full'));
    });
  });

  it("works in the user's tenant, with no API key, whatever context it is called in", async () => {
    const tenantUser = await createUser({ tenantId: 'tenant-a' });
    const user = await createUser();
    const configReadIn: unknown[] = [];
    const ctx = open({
      getAppConfig: async () => {
        configReadIn.push(tenantStorage.getStore());
        return appConfig as AppConfig;
      },
    });
    const keySpend = { inputTokens: 0, outputTokens: 0 };

    await ctx.spend.recordUsage(entryOf(tenantUser));
    await tenantStorage.run({ tenantId: 'tenant-b', keyId: 'key-1', keySpend }, async () => {
      await ctx.spend.recordUsage(entryOf(tenantUser));
      await ctx.spend.recordUsage(entryOf(user));
    });

    expect(configReadIn).toEqual([
      { tenantId: 'tenant-a', userId: tenantUser },
      { tenantId: 'tenant-a', userId: tenantUser },
      { tenantId: undefined, userId: user },
    ]);
    const tenantRows = await transactionsOf(tenantUser);
    expect(tenantRows.map((row) => row.tenantId)).toEqual(Array(4).fill('tenant-a'));
    const rows = await transactionsOf(user);
    expect(rows.map((row) => row.tenantId)).toEqual([undefined, undefined]);
    expect([...tenantRows, ...rows].some((row) => row.keyId)).toBe(false);
    expect(keySpend).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("prices Google at the operator's rates", async () => {
    const model = 'gemini-3.8-flash';
    const tokenConfig = { [model]: { prompt: 7, completion: 11, cacheRead: 3 } };
    appConfig = { endpoints: { google: { tokenConfig } } } as Partial<AppConfig>;
    const user = await createUser();
    const usage = { input: 25, write: 0, read: 80, output: 50 };

    await open().spend.recordUsage(entryOf(user, { model, endpoint: 'google', usage }));

    const [prompt, completion] = await transactionsOf(user);
    expect(prompt.tokenValue).toBe(-(25 * 7 + 80 * 3));
    expect(completion.tokenValue).toBe(-(50 * 11));
  });

  it('attaches the energy estimate to the completion, so account totals stay complete', async () => {
    const model = 'gemini-3.8-flash';
    const user = await createUser();
    const usage = { input: 25, write: 0, read: 80, output: 50 };

    await open().spend.recordUsage(entryOf(user, { model, endpoint: 'google', usage }));

    const [prompt, completion] = await transactionsOf(user);
    expect(prompt.impacts).toBeUndefined();
    expect(completion.impacts).toEqual(estimateImpacts({ model, outputTokens: 50 }));
    expect(await methods.getImpactsTotals({ user })).toMatchObject({ partial: false });
  });
});

describe('groups.membersChanged', () => {
  it('drops the cached groups of a member the add-on took out of a group', async () => {
    const userId = await createUser();
    const { Group } = mongoose.models;
    const group = await Group.create({ name: 'Lab', source: 'local', memberIds: [userId] });
    const groupsOf = async () =>
      (await methods.getUserPrincipals({ userId, role: 'USER', idOnTheSource: null }))
        .filter(({ principalType }) => principalType === PrincipalType.GROUP)
        .map(({ principalId }) => String(principalId));
    expect(await groupsOf()).toEqual([String(group._id)]);

    await Group.updateOne({ _id: group._id }, { $pull: { memberIds: userId } });
    expect(await groupsOf()).toEqual([String(group._id)]);
    await open().groups.membersChanged([userId]);

    expect(await groupsOf()).toEqual([]);
  });
});
