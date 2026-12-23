const { ErrorTypes } = require('librechat-data-provider');
const { hashSecret } = require('@librechat/api');
const accountIsBanned = require('~/cache/accountBan');
const { findUser, updateUser } = require('~/models');
const localLogin = require('./localStrategy');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('~/cache/accountBan', () => jest.fn());
jest.mock('~/models', () => ({ findUser: jest.fn(), updateUser: jest.fn() }));

const email = 'person@example.com';

/** Resolves with what the strategy hands to its passport callback. */
const signIn = (password) =>
  new Promise((resolve, reject) => {
    const req = { body: { email, password }, ip: '127.0.0.1' };
    localLogin()._verify(req, email, password, (error, user, info) =>
      error ? reject(error) : resolve({ user, info }),
    );
  });

describe('localStrategy with a switched-off account', () => {
  let stored;

  beforeAll(async () => {
    stored = { _id: 'person', email, password: await hashSecret('right-password') };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    accountIsBanned.mockResolvedValue(false);
    findUser.mockResolvedValue({ ...stored, deactivatedAt: new Date() });
  });

  it('says so to someone who knows the password and writes nothing', async () => {
    expect(await signIn('right-password')).toEqual({
      user: false,
      info: { message: ErrorTypes.AUTH_DEACTIVATED },
    });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('says only that the password is wrong to anyone else', async () => {
    expect(await signIn('wrong-password')).toEqual({
      user: false,
      info: { message: 'Incorrect password.' },
    });
  });

  it('signs the person in once the date is gone', async () => {
    findUser.mockResolvedValue({ ...stored, emailVerified: true });
    expect((await signIn('right-password')).user).toMatchObject({ _id: 'person' });
  });
});
