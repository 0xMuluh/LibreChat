const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ErrorTypes } = require('librechat-data-provider');
const { hashSecret } = require('@librechat/api');
const { createModels } = require('@librechat/data-schemas');

createModels(mongoose);
const localLogin = require('./localStrategy');

const email = 'user@example.com';
const password = 'correct-password';
const banViolations = process.env.BAN_VIOLATIONS;

function signIn(candidate = password) {
  return new Promise((resolve, reject) => {
    const strategy = localLogin();
    strategy.success = (user) => resolve({ email: user.email });
    strategy.fail = (info) => resolve({ message: info.message });
    strategy.error = reject;
    strategy.authenticate({ body: { email, password: candidate }, ip: '127.0.0.1' });
  });
}

/** Writes the record as given, so it can lack fields that the schema would fill in. */
async function store(fields) {
  const users = mongoose.models.User.collection;
  await users.deleteMany({});
  await users.insertOne({ email, emailVerified: true, ...fields });
}

describe('localStrategy', () => {
  let mongo;
  let hash;

  beforeAll(async () => {
    process.env.BAN_VIOLATIONS = 'false';
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    hash = await hashSecret(password, 4);
  });

  afterAll(async () => {
    process.env.BAN_VIOLATIONS = banViolations;
    await mongoose.disconnect();
    await mongo?.stop();
  });

  it.each(['openid', 'saml', 'google', 'ldap'])(
    'answers a %s account with a stored password like one without a password',
    async (provider) => {
      await store({ provider });
      const missing = await signIn();
      await store({ provider, password: hash });

      expect(await signIn()).toEqual(missing);
      expect(missing).toEqual({ message: 'Email does not exist.' });
    },
  );

  it.each([
    ['local', { provider: 'local' }],
    ['null', { provider: null }],
    ['missing', {}],
  ])('signs in an account whose provider is %s', async (_name, fields) => {
    await store({ ...fields, password: hash });

    expect(await signIn()).toEqual({ email });
  });

  describe('with a switched-off account', () => {
    const read = () => mongoose.models.User.collection.findOne({ email });

    /** Old and unverified, so that a sign-in that got further would mark the address verified. */
    beforeEach(() =>
      store({
        provider: 'local',
        password: hash,
        emailVerified: false,
        createdAt: new Date(0),
        deactivatedAt: new Date(),
      }),
    );

    it('says so to someone who knows the password and writes nothing', async () => {
      const before = await read();
      expect(await signIn()).toEqual({ message: ErrorTypes.AUTH_DEACTIVATED });
      expect(await read()).toEqual(before);
    });

    it('says only that the password is wrong to anyone else', async () => {
      expect(await signIn('wrong-password')).toEqual({ message: 'Incorrect password.' });
    });

    it('signs the person in once the date is gone', async () => {
      await store({ provider: 'local', password: hash, deactivatedAt: null });
      expect(await signIn()).toEqual({ email });
    });
  });
});
