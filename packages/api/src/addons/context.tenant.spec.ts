/**
 * `ctx.spend.recordUsage` under strict tenant isolation, which is read once per process and so
 * needs a file of its own.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, runAsSystem } from '@librechat/data-schemas';
import type { AppConfig, ITransaction } from '@librechat/data-schemas';
import type { AddonContext, AddonCore } from './loader';
import { createAddonContext } from './loader';

let mongoServer: MongoMemoryServer;
let ctx: AddonContext;

const record = (userId: string) =>
  ctx.spend.recordUsage({
    userId,
    conversationId: 'report:65f000000000000000000001/claude-opus-5',
    model: 'claude-opus-5',
    endpoint: 'anthropic',
    usage: { input: 10, write: 0, read: 0, output: 5 },
    context: 'reports',
  });

const createUser = (fields: { tenantId?: string }) =>
  runAsSystem(async () => {
    const { User, Balance } = mongoose.models;
    const email = `${new mongoose.Types.ObjectId()}@example.com`;
    const user = await User.create({ email, provider: 'local', role: 'USER', ...fields });
    await Balance.create({ user: user._id, tokenCredits: 1000, ...fields });
    return user._id.toString();
  });

const read = (user: string) =>
  runAsSystem(async () => {
    const { Transaction, Balance } = mongoose.models;
    const balance = await Balance.findOne({ user }).lean<{ tokenCredits: number }>();
    return {
      rows: await Transaction.find({ user }).lean<ITransaction[]>(),
      credits: balance?.tokenCredits,
    };
  });

beforeAll(async () => {
  process.env.TENANT_ISOLATION_STRICT = 'true';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  ({ ctx } = createAddonContext('budgets', {
    ...createMethods(mongoose),
    mongoose,
    models: mongoose.models,
    getAppConfig: async () => ({ balance: { enabled: true } }) as AppConfig,
  } as unknown as AddonCore));
});

afterAll(async () => {
  delete process.env.TENANT_ISOLATION_STRICT;
  await mongoose.disconnect();
  await mongoServer?.stop();
});

test("records and debits in the user's tenant when called outside any tenant", async () => {
  const user = await createUser({ tenantId: 'tenant-a' });

  await record(user);

  const { rows, credits } = await read(user);
  expect(rows.map((row) => row.tenantId)).toEqual(['tenant-a', 'tenant-a']);
  expect(credits).toBe(rows.reduce((left, row) => left + row.tokenValue!, 1000));
  expect(credits).toBeLessThan(1000);
});

test('rejects for a user without a tenant, whom strict isolation lets do nothing', async () => {
  const user = await createUser({});

  await expect(record(user)).rejects.toThrow('without tenant context');

  expect(await read(user)).toEqual({ rows: [], credits: 1000 });
});
