const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Constants } = require('librechat-data-provider');
const { createModels } = require('@librechat/data-schemas');

const mockViewer = { current: null };
const mockRefusal = { current: null };

jest.mock('~/server/middleware/optionalJwtAuth', () => (req, _res, next) => {
  if (mockViewer.current) {
    req.user = mockViewer.current;
  }
  next();
});
jest.mock('~/server/middleware/canAccessSharedNote', () => (_req, _res, next) => next());
jest.mock('~/server/services/NoteCells/engineClient', () => ({ checkCitations: jest.fn() }));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  guardConversationWrite: (kind) => (_req, res, next) =>
    mockRefusal.current === kind ? res.status(423).json({ error: 'locked' }) : next(),
}));

createModels(mongoose);
const models = require('~/server/services/NoteCells/models');

const owner = 'owner-1';
const conversationId = 'convo-private';
const id = () => new mongoose.Types.ObjectId();
const ids = { shown: id(), later: id() };

const seedReview = (_id) =>
  models.NoteReview.create({
    _id,
    conversationId,
    user: owner,
    repository: 'lab/paper',
    url: 'https://github.com/lab/paper',
    ref: 'HEAD',
    commit: 'a'.repeat(40),
    files: [{ path: 'a.R', language: 'r', content: 'x <- 1\ny <- 2\n', lines: 2 }],
    skipped: [{ path: 'renv/', reason: 'installed or copied packages' }],
  });

const seedComment = (fields) =>
  models.NoteReviewComment.create({
    reviewId: ids.shown,
    conversationId,
    user: owner,
    author: 'agent',
    type: 'fix',
    path: 'a.R',
    fromLine: 1,
    toLine: 1,
    quote: 'x <- 1',
    title: 'T',
    why: 'W',
    ...fields,
  });

const answer = (messageId, parentMessageId, reviewId) => ({
  messageId,
  parentMessageId,
  isCreatedByUser: false,
  text: '',
  content: [
    {
      type: 'tool_call',
      tool_call: {
        id: `call_${messageId}`,
        name: 'start_code_review_mcp_notethreads',
        args: '{"repository":"lab/paper"}',
        output: `<!-- noteReview reviewId=${reviewId} -->\n[review_id: "${reviewId}"]`,
      },
    },
  ],
});

/** Two reviews; the share stops after the answer that started the first. */
async function seedNote() {
  const messages = await mongoose.models.Message.insertMany(
    [
      { messageId: 'u1', parentMessageId: Constants.NO_PARENT, isCreatedByUser: true, text: 'q1' },
      answer('a1', 'u1', ids.shown),
      { messageId: 'u2', parentMessageId: 'a1', isCreatedByUser: true, text: 'q2' },
      answer('a2', 'u2', ids.later),
    ].map((message) => ({ ...message, conversationId, user: owner })),
  );
  await mongoose.models.Conversation.create({ conversationId, user: owner, endpoint: 'openAI' });
  await mongoose.models.SharedLink.create({
    shareId: 'share-1',
    conversationId,
    user: owner,
    title: 'Shared note',
    targetMessageId: 'a1',
    messages: messages.map((message) => message._id),
  });
  await seedReview(ids.shown);
  await seedReview(ids.later);
}

describe('note routes: code reviews', () => {
  let mongoServer;
  let app;
  let comment;

  const reviews = (note) => `/api/notes/${note}/reviews`;
  const shown = (note) => `${reviews(note)}/${ids.shown}`;
  const mine = { type: 'check', title: 'Mine', why: 'W', path: 'a.R', fromLine: 2, toLine: 2 };

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    app = express();
    app.use(express.json());
    app.use('/api/notes', require('../notes'));
  });

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    mockViewer.current = { id: owner };
    mockRefusal.current = null;
    await seedNote();
    comment = await seedComment({
      mark: 'right',
      markedAt: new Date(),
      original: { title: 'First title' },
    });
    await seedComment({ removed: true, title: 'Removed' });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('gives the owner the reviews of the note with every comment', async () => {
    const list = await request(app).get(reviews(conversationId)).expect(200);
    expect(list.body.reviews).toMatchObject([
      { id: String(ids.shown), repository: 'lab/paper', counts: { comments: 1, marked: 1 } },
      { id: String(ids.later), counts: { comments: 0, marked: 0 } },
    ]);

    const { body } = await request(app).get(shown(conversationId)).expect(200);
    expect(body.review.files).toEqual([
      { path: 'a.R', language: 'r', content: 'x <- 1\ny <- 2\n', lines: 2 },
    ]);
    expect(body.comments).toMatchObject([
      { id: String(comment._id), mark: 'right', removed: false, edited: true },
      { title: 'Removed', removed: true, edited: false },
    ]);
  });

  it("takes a person's comment and fills in the quote", async () => {
    const { body } = await request(app)
      .post(`${shown(conversationId)}/comments`)
      .send({ ...mine, user: 'x', author: 'agent', mark: 'right', conversationId: 'x' })
      .expect(201);
    expect(body).toMatchObject({ author: 'person', quote: 'y <- 2', mark: null });
    expect(await models.NoteReviewComment.findById(body.id).lean()).toMatchObject({
      conversationId,
      user: owner,
    });
  });

  it('marks, removes and puts back a comment', async () => {
    const change = async (body) =>
      (
        await request(app)
          .patch(`${shown(conversationId)}/comments/${comment._id}`)
          .send(body)
          .expect(200)
      ).body;
    expect(await change({ mark: 'not_worth_saying' })).toMatchObject({ mark: 'not_worth_saying' });
    expect(await change({ removed: true })).toMatchObject({ removed: true });
    expect(await change({ removed: false })).toMatchObject({ removed: false });
  });

  it('refuses bad input and unknown ids', async () => {
    const add = (body) =>
      request(app)
        .post(`${shown(conversationId)}/comments`)
        .send(body);
    expect((await add({ ...mine, toLine: 9 })).status).toBe(400);
    expect((await add({ ...mine, path: { $ne: null } })).status).toBe(400);
    expect((await add({ ...mine, title: { $ne: null } })).status).toBe(400);
    for (const reviewId of ['x', String(id())]) {
      await request(app)
        .get(`${reviews(conversationId)}/${reviewId}`)
        .expect(404);
    }
    for (const commentId of ['x', String(id())]) {
      await request(app)
        .patch(`${shown(conversationId)}/comments/${commentId}`)
        .send({ mark: 'right' })
        .expect(404);
    }
  });

  it('asks the add-ons before a write', async () => {
    mockRefusal.current = 'note.revise';
    await request(app)
      .post(`${shown(conversationId)}/comments`)
      .send(mine)
      .expect(423);
    await request(app)
      .patch(`${shown(conversationId)}/comments/${comment._id}`)
      .send({ mark: 'wrong' })
      .expect(423);
    expect(await models.NoteReviewComment.countDocuments()).toBe(2);
    expect((await models.NoteReviewComment.findById(comment._id)).mark).toBe('right');
  });

  it.each([conversationId, 'share-1'])(
    "takes no write to another user's review, by the id %s",
    async (note) => {
      mockViewer.current = { id: 'someone-else' };
      await request(app)
        .post(`${shown(note)}/comments`)
        .send(mine)
        .expect(404);
      await request(app)
        .patch(`${shown(note)}/comments/${comment._id}`)
        .send({ removed: true })
        .expect(404);
      expect(await models.NoteReviewComment.countDocuments()).toBe(2);
      expect((await models.NoteReviewComment.findById(comment._id)).removed).toBe(false);
    },
  );

  it("does not open another user's note, nor its review from one's own", async () => {
    mockViewer.current = { id: 'someone-else' };
    await request(app).get(reviews(conversationId)).expect(404);
    await request(app).get(shown(conversationId)).expect(404);

    await mongoose.models.Conversation.create({
      conversationId: 'convo-theirs',
      user: 'someone-else',
      endpoint: 'openAI',
    });
    await request(app).get(shown('convo-theirs')).expect(404);
    await request(app)
      .post(`${shown('convo-theirs')}/comments`)
      .send(mine)
      .expect(404);
    expect(await models.NoteReviewComment.countDocuments()).toBe(2);
  });

  it('shows a share only the reviews it refers to, without marks and removed comments', async () => {
    mockViewer.current = null;
    const list = await request(app).get(reviews('share-1')).expect(200);
    expect(list.body.reviews).toHaveLength(1);
    expect(list.body.reviews[0]).toMatchObject({ id: String(ids.shown), counts: { comments: 1 } });
    expect(list.body.reviews[0].counts).not.toHaveProperty('marked');

    const res = await request(app).get(shown('share-1')).expect(200);
    expect(res.body.comments.map((one) => one.id)).toEqual([String(comment._id)]);
    for (const hidden of ['mark', 'markedAt', 'updatedAt', 'original', 'user', 'conversationId']) {
      expect(res.body.comments[0]).not.toHaveProperty(hidden);
      expect(res.body.review).not.toHaveProperty(hidden);
    }
    for (const secret of [owner, conversationId, 'First title', 'Removed']) {
      expect(res.text).not.toContain(secret);
    }

    await request(app)
      .get(`${reviews('share-1')}/${ids.later}`)
      .expect(404);
    await request(app)
      .post(`${shown('share-1')}/comments`)
      .send(mine)
      .expect(401);
  });
});
