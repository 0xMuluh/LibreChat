import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordApplicationStorage } from './application';
import { createDiscordAdmissionLookup } from './admission';
import { createDiscordBindingStorage } from './binding';
import { createDiscordConsentStorage } from './consent';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordInstallStorage } from './flow';
import { createDiscordGuildStorage } from './guild';
import { createModels } from '~/models';

describe('a Discord bot whose owners are switched off', () => {
  const db = new mongoose.Mongoose();
  const tenantId = 'switched-off-owners';
  const applicationId = '123456789012345678';
  const guildId = '123456789012345680';
  const channelId = '123456789012345681';
  let mongo: MongoMemoryServer;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await db.connect(mongo.getUri(), { autoIndex: false });
    createModels(db);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('keeps working for their colleagues, and refuses the owners themselves', () =>
    tenantStorage.run({ tenantId }, async () => {
      const apps = createDiscordApplicationStorage(db);
      const guilds = createDiscordGuildStorage(db);
      const bindings = createDiscordBindingStorage(db);
      const people = Array.from({ length: 4 }, () => new mongoose.Types.ObjectId());
      const [appOwner, installer, binder, colleague] = people.map(String);
      await db.models.User.collection.insertMany(people.map((_id) => ({ _id, tenantId })));

      // Each part is set up by another person, so every check of an owner decides alone.
      const revision = randomUUID();
      const publicKey = 'ab'.repeat(32);
      const application = {
        applicationId,
        operationId: revision,
        claimTtlMs: 60000,
        credentials: {
          botUserId: '22',
          publicKey,
          encryptedBotToken: 'encrypted-bot',
          encryptedClientSecret: 'encrypted-client',
        },
      };
      expect(await apps.configure({ ...application, actorId: appOwner })).toMatchObject({
        ok: true,
      });
      const registration = {
        revision,
        version: 1,
        token: randomUUID(),
        generation: randomUUID(),
        status: { state: 'registered' as const },
        intents: {},
        owned: {},
      };
      expect(await apps.saveRegistration({ applicationId, value: registration })).toBe(true);
      const server = {
        applicationId,
        applicationRevision: revision,
        guildId,
        name: 'Lab',
        operationId: randomUUID(),
        claimTtlMs: 60000,
      };
      const installed = await guilds.connect({ ...server, actorId: installer });
      if (!installed.ok) throw new Error(installed.code);
      const { guild } = installed;
      const { installationId } = guild;
      const destination = {
        applicationId,
        guildId,
        installationId,
        externalChannelId: channelId,
      };
      const binding = {
        ...destination,
        agentId: 'agent',
        applicationRevision: revision,
        installationRevision: guild.revision,
      };
      const bound = await bindings.assign({
        ...binding,
        actorId: binder,
        operationId: randomUUID(),
      });
      if (!bound.ok) throw new Error(bound.code);

      await db.models.User.collection.updateMany(
        { _id: { $in: people.slice(0, 3) } },
        { $set: { deactivatedAt: new Date() } },
      );

      // What the bot reads to answer in the channel.
      expect(await apps.credentials(applicationId)).toMatchObject({ revision });
      expect(await bindings.read(destination)).toMatchObject({ token: bound.revision });
      expect((await bindings.list('agent', 10)).bindings).toHaveLength(1);
      expect(await guilds.read(applicationId, guildId)).toEqual(guild);
      expect(await guilds.identify(installationId)).toEqual(guild);
      expect(await apps.registration(applicationId, revision)).toEqual(registration);
      expect(
        await createDiscordAdmissionLookup(db)(
          { tenantId, publicKey, revision, generation: revision },
          { applicationId, guildId, channelId },
        ),
      ).toMatchObject({ bindingRevision: bound.revision });

      // A colleague links their account in it.
      const consent = {
        applicationId,
        guildId,
        installationId,
        channelId,
        actorId: '123456789012345682',
        applicationOwner: appOwner,
        installationOwner: installer,
        bindingRevision: bound.revision,
        registrationGeneration: registration.generation,
      };
      const expiresAt = new Date(Date.now() + 60000);
      expect(
        await createDiscordConsentStorage(db).issue(
          consent,
          { eventId: '1300000000000000000', leaseUntil: expiresAt },
          { linkId: randomUUID(), ticketHash: randomBytes(32).toString('hex'), expiresAt },
        ),
      ).toMatchObject({ state: 'pending' });

      // Another manager sees to the application and the server.
      const installs = createDiscordInstallStorage(db);
      const reconnect = (userId: string) =>
        installs.start({
          userId,
          applicationId,
          applicationRevision: revision,
          installationId,
          installationRevision: guild.revision,
          stateHash: randomBytes(32).toString('hex'),
          sessionHash: randomBytes(32).toString('hex'),
          expiresAt,
        });
      expect(await reconnect(colleague)).toMatchObject({ ok: true });
      expect(await guilds.connect({ ...server, actorId: colleague })).toEqual(installed);
      expect(
        await apps.configure({
          ...application,
          actorId: colleague,
          expectedRevision: randomUUID(),
        }),
      ).toMatchObject({ ok: true });
      const second = { ...registration, token: randomUUID() };
      expect(
        await apps.saveRegistration({
          applicationId,
          expectedToken: registration.token,
          value: second,
        }),
      ).toBe(true);
      // A registration interrupted halfway is finished by the next save of the same one.
      const third = { ...registration, token: randomUUID(), generation: randomUUID() };
      await createApplicationModel(db).updateOne(
        { _id: applicationId },
        { $set: { registrationChange: { previous: registration.generation, next: third } } },
      );
      expect(
        await apps.saveRegistration({ applicationId, expectedToken: second.token, value: third }),
      ).toBe(true);

      // The owners may do none of it.
      const operationId = randomUUID();
      const refresh = { ...server, operationId, expectedRevision: guild.revision };
      const refused = { ok: false, code: 'owner_unavailable' };
      expect(await reconnect(installer)).toEqual({
        ok: false,
        error: { code: 'principal_unavailable' },
      });
      expect(await guilds.connect({ ...refresh, actorId: installer })).toEqual(refused);
      expect(
        await bindings.assign({
          ...binding,
          actorId: binder,
          operationId,
          expectedRevision: bound.revision,
        }),
      ).toEqual(refused);
      expect(await guilds.connect({ ...refresh, actorId: colleague })).toMatchObject({ ok: true });
    }));
});
