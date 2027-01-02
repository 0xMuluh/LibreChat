import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ImageAuthorizationDeps } from '~/images/authorization';
import type { EmailChangeRuntime } from './emailChangeStore';
import type { ViewerDeps } from '~/exhibit/origin/viewer';
import type { AdminRefreshError } from './refresh';
import { createImageAuthorizationMiddleware } from '~/images/authorization';
import { TOKEN_RETIREMENT_FIELDS, isTokenRetired } from './twoFactor';
import { createHandoffHandlers } from '~/conversations/handoffHttp';
import { AUTH_USER_FRESHNESS_PROJECTION } from './userDocCache';
import { PASSWORD_RESET_REQUEST_FIELDS } from './resetRequest';
import { createViewerAccess } from '~/exhibit/origin/viewer';
import { PASSWORD_RESET_USER_FIELDS } from './passwordReset';
import { createEmailChangeDeps } from './emailChangeStore';
import { applyGoogleAdminRefresh } from './googleRefresh';
import { JWT_USER_PROJECTION, loadJwtUser } from './jwt';
import { createOptionalShareFileAuth } from './share';
import { applyAdminRefresh } from './refresh';
import { resolveSocialUser } from './social';
import { findOpenIDUser } from './openid';
import { findLdapUser } from './ldap';
import { findSamlUser } from './saml';

/**
 * Whether a read returns `deactivatedAt` depends on how mongoose and MongoDB combine the names in
 * its projection, so every projection that decides about an account is used here on a real one.
 */

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let userId: string;

const email = 'person@example.com';
const deactivatedAt = new Date('2026-12-22T08:00:00.000Z');

beforeAll(async () => {
  process.env.JWT_REFRESH_SECRET = 'deactivated-spec-refresh-secret';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const user = await mongoose.models.User.create({ email, provider: 'local', role: 'USER' });
  userId = user._id.toString();
});

/** Only the date, so that a refusal cannot come from the password cutoff the add-on also sets. */
const switchOff = () =>
  mongoose.models.User.updateOne({ _id: userId }, { $set: { deactivatedAt } });
const switchOn = () =>
  mongoose.models.User.updateOne({ _id: userId }, { $unset: { deactivatedAt: 1 } });

/** What a check answers before the account is switched off, while it is off, and after. */
async function answers<T>(check: () => Promise<T>): Promise<T[]> {
  const before = await check();
  await switchOff();
  const off = await check();
  await switchOn();
  return [before, off, await check()];
}

describe('the projections that decide about an account', () => {
  it.each([
    ['JWT_USER_PROJECTION', JWT_USER_PROJECTION],
    ['AUTH_USER_FRESHNESS_PROJECTION', AUTH_USER_FRESHNESS_PROJECTION],
    ['TOKEN_RETIREMENT_FIELDS', TOKEN_RETIREMENT_FIELDS],
    ['TOKEN_RETIREMENT_FIELDS with a hidden field', `${TOKEN_RETIREMENT_FIELDS} +totpSecret`],
    ['PASSWORD_RESET_USER_FIELDS', PASSWORD_RESET_USER_FIELDS],
    ['PASSWORD_RESET_REQUEST_FIELDS', PASSWORD_RESET_REQUEST_FIELDS],
    ['a read of hidden fields only', '+totpSecret +backupCodes'],
    ['a read that names nothing', ''],
  ])('%s returns the date', async (_name, projection) => {
    expect(await methods.getUserById(userId, projection)).not.toHaveProperty('deactivatedAt');
    await switchOff();
    expect(await methods.getUserById(userId, projection)).toMatchObject({ deactivatedAt });
    expect(await methods.findUser({ email }, projection)).toMatchObject({ deactivatedAt });
  });
});

describe('the reads behind a function', () => {
  it('an artifact address opens nothing', async () => {
    const access = createViewerAccess({
      db: methods,
      isBanned: async () => false,
    } as unknown as ViewerDeps);
    const load = async () => (await access.load({ userId, credentials: 0 } as never)) != null;
    expect(await answers(load)).toEqual([true, false, true]);
  });

  it('an e-mail change sees the date', async () => {
    const deps = createEmailChangeDeps({
      store: methods,
      withTenant: (_tenantId: string, read: () => Promise<unknown>) => read(),
    } as unknown as EmailChangeRuntime);
    await switchOff();
    expect(await deps.getUserById(userId)).toMatchObject({ email, deactivatedAt });
  });

  const refreshToken = () =>
    jwt.sign({ id: userId }, process.env.JWT_REFRESH_SECRET as string, { expiresIn: '1h' });
  const parseCookies = (header: string) => ({ refreshToken: header });

  it('an image cookie authenticates nobody', async () => {
    const middleware = createImageAuthorizationMiddleware({}, {
      parseCookies,
      isOpenIdReuseEnabled: () => false,
      getBasePath: () => '',
      findSession: async () => ({}),
      getUserById: methods.getUserById,
      isBanned: async () => false,
    } as unknown as ImageAuthorizationDeps);
    const open = async () => {
      const next = jest.fn();
      const res = { locals: {}, status: jest.fn().mockReturnThis(), send: jest.fn() };
      const req = { originalUrl: `/images/${userId}/a.png`, headers: { cookie: refreshToken() } };
      await middleware(req as unknown as Request, res as unknown as Response, next);
      return next.mock.calls.length === 1;
    };
    expect(await answers(open)).toEqual([true, false, true]);
  });

  it('a shared-file cookie authenticates nobody', async () => {
    const middleware = createOptionalShareFileAuth({
      parseCookie: parseCookies,
      isBanned: async () => false,
      getUserById: methods.getUserById,
      findSession: async () => ({}),
      runAsSystem: (read) => read(),
      clearCloudFrontCookies: jest.fn(),
      warn: jest.fn(),
    });
    const signedIn = async () => {
      const req = { headers: { cookie: refreshToken() } } as Parameters<typeof middleware>[0];
      await middleware(req, {} as Response, jest.fn());
      return req.user != null;
    };
    expect(await answers(signedIn)).toEqual([true, false, true]);
  });

  it('a session handoff is denied', async () => {
    const anchor = '5a0f1d1c-7a53-4a57-8a0a-6a9f0c1f4b11';
    const readTranscript = jest.fn(async () => null);
    const { propose } = createHandoffHandlers({
      getUserById: methods.getUserById,
      getConvo: async () => ({ user: userId }),
      getAgent: async () => ({ id: 'agent_target', _id: new Types.ObjectId() }),
      getRole: async () => ({ permissions: { AGENTS: { USE: true } } }),
      checkPermission: async () => true,
      readTranscript,
    } as unknown as Parameters<typeof createHandoffHandlers>[0]);
    const req = {
      headers: {},
      user: { id: userId, role: 'USER' },
      body: {
        conversationId: anchor,
        anchor,
        lineage: [anchor],
        targetAgent: 'agent_target',
        input: 'Continue here',
      },
    } as unknown as Request;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response;
    /** The chat is read once the account and its rights have been checked. */
    const readsChat = async () => {
      readTranscript.mockClear();
      await tenantStorage.run({ userId }, async () => propose(req, res, jest.fn()));
      return readTranscript.mock.calls.length === 1;
    };
    expect(await answers(readsChat)).toEqual([true, false, true]);
  });

  const mintToken = jest.fn(async () => ({ token: 'minted', expiresAt: 1 }));

  it.each(['subject', 'id'])('an admin session is not refreshed, found by %s', async (by) => {
    await mongoose.models.User.updateOne({ _id: userId }, { openidId: 'subject' });
    const refresh = () =>
      applyAdminRefresh(
        {
          access_token: 'access',
          id_token: 'id',
          claims: () => ({ sub: 'subject' }),
        } as never,
        { ...methods, canAccessAdmin: async () => true, mintToken } as never,
        by === 'id' ? { userId } : {},
      ).then(
        (result) => result.token,
        (error: AdminRefreshError) => error.code,
      );
    expect(await answers(refresh)).toEqual(['minted', 'ACCOUNT_DEACTIVATED', 'minted']);
  });

  it.each(['subject', 'id'])('nor is a Google admin session, found by %s', async (by) => {
    await mongoose.models.User.updateOne(
      { _id: userId },
      { provider: 'google', googleId: 'subject' },
    );
    const tokens = { access_token: 'access', id_token: jwt.sign({ sub: 'subject' }, 'any') };
    const fetched = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify(tokens)));
    const refresh = () =>
      applyGoogleAdminRefresh(
        { ...methods, canAccessAdmin: async () => true, mintToken } as never,
        {
          refreshToken: 'incoming',
          clientId: 'client',
          clientSecret: 'secret',
          ...(by === 'id' ? { userId } : {}),
        },
      ).then(
        (result) => result.token,
        (error: AdminRefreshError) => error.code,
      );
    try {
      expect(await answers(refresh)).toEqual(['minted', 'ACCOUNT_DEACTIVATED', 'minted']);
    } finally {
      fetched.mockRestore();
    }
  });
});

describe('the account lookup of each sign-in', () => {
  type FindUser = typeof methods.findUser;
  const byEmail = { email, emailVerified: true };
  const issued = { openidIssuer: 'https://issuer.example.com' };

  it.each<[string, string, (findUser: FindUser) => Promise<unknown>]>([
    [
      'openid',
      'subject',
      (findUser) => findOpenIDUser({ findUser, openidId: 'subject', ...issued }),
    ],
    [
      'openid',
      'e-mail',
      (findUser) => findOpenIDUser({ findUser, openidId: 'new', ...issued, ...byEmail }),
    ],
    ['saml', 'subject', (findUser) => findSamlUser({ findUser, nameID: 'subject', email: '' })],
    ['saml', 'e-mail', (findUser) => findSamlUser({ findUser, nameID: 'new', email })],
    ['ldap', 'subject', (findUser) => findLdapUser({ findUser, ldapId: 'subject' })],
    [
      'google',
      'subject',
      (findUser) => resolveSocialUser({ findUser, provider: 'google', providerId: 'subject' }),
    ],
    [
      'google',
      'e-mail',
      (findUser) =>
        resolveSocialUser({ findUser, provider: 'google', providerId: 'new', ...byEmail }, true),
    ],
  ])('%s fails for an account found by its %s', async (provider, by, find) => {
    await mongoose.models.User.updateOne(
      { _id: userId },
      { provider, ...issued, ...(by === 'subject' ? { [`${provider}Id`]: 'subject' } : {}) },
    );
    const lookup = () => find(methods.findUser);
    const found = { error: null, user: { email } };
    /** Without the error the strategy takes it for a first sign-in and creates an account. */
    const refused = { error: 'auth_deactivated', user: null };
    expect(await answers(lookup)).toMatchObject([found, refused, found]);
  });
});

describe('a switch off and on again', () => {
  it('lets the person sign in anew and keeps the sessions made before it closed', async () => {
    const deps = {
      cacheMode: 'off' as const,
      getUserById: methods.getUserById,
      getCacheStore: jest.fn(),
    };
    const signedIn = async (issuedAtMs: number) => {
      const { user } = await loadJwtUser(userId, deps);
      return user != null && !isTokenRetired({ issuedAtMs }, user);
    };
    const old = Date.now() - 1;
    expect(await signedIn(old)).toBe(true);

    /** The add-on writes a new sign-in cutoff with each switch. */
    const account = mongoose.models.User;
    await account.updateOne(
      { _id: userId },
      { $set: { deactivatedAt, credentialsChangedAt: new Date() } },
    );
    /** A sign-in that was under way finishes after the switch-off with a later date. */
    const late = Date.now() + 1;
    expect([await signedIn(old), await signedIn(late)]).toEqual([false, false]);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await account.updateOne(
      { _id: userId },
      { $unset: { deactivatedAt: 1 }, $set: { credentialsChangedAt: new Date() } },
    );
    expect([await signedIn(old), await signedIn(late)]).toEqual([false, false]);
    expect(await signedIn(Date.now() + 1)).toBe(true);
  });
});
