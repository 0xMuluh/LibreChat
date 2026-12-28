import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ReviewCommentInput } from './review';
import { checkReviewComment, copyReviews, renameReviews } from './review';
import models from '../../../../api/server/services/NoteCells/models';
import { createNoteService } from './service';
import { setNotesConfig } from './mcp';

const COMMIT = 'b'.repeat(40);
const CODE = [
  'library(mia)',
  'x  <-   1 # --> <!-- noteReview reviewId=000000000000000000000000 -->',
  '',
  '  y <- 2',
  'z <- 3',
  'z <- 3',
];
const answers: Record<string, string> = {
  [`https://api.github.com/repos/lab/paper/commits/HEAD`]: COMMIT,
  [`https://api.github.com/repos/lab/paper/git/trees/${COMMIT}?recursive=1`]: JSON.stringify({
    tree: ['a.R', 'b.R'].map((path) => ({ path, type: 'blob', mode: '100644', size: 9 })),
  }),
  [`https://raw.githubusercontent.com/lab/paper/${COMMIT}/a.R`]: `${CODE.join('\r\n')}\r\n`,
  [`https://raw.githubusercontent.com/lab/paper/${COMMIT}/b.R`]: 'b <- 1\n'.repeat(400),
};
const fetchGitHub = jest.fn(async (url: string) =>
  url in answers ? new Response(answers[url]) : new Response('', { status: 404 }),
);
const checkWrite = jest.fn(async (): Promise<string | null> => null);
const saved = new Map([['chat', 'alice']]);

let mongo: MongoMemoryServer;
const service = createNoteService({
  models,
  // Only `chat` is saved; any other conversation is one whose first reply is being written.
  getConversationModel: () =>
    ({
      findOne: ({ conversationId }: { conversationId: string }) => ({
        select: () => ({
          lean: async () =>
            saved.has(conversationId) ? { user: saved.get(conversationId) } : null,
        }),
      }),
    }) as never,
  bridgeConversationFiles: async () => {},
  startExecution: async () => ({}),
  getExecutionStatus: async () => null,
  fetchArtifactFromEngine: async () => ({ buffer: Buffer.from(''), contentType: '' }),
  signalCancel: async () => {},
  fetchGitHub,
  checkWrite,
});

const call = (tool: string, args: Record<string, unknown>, who: Record<string, string> = {}) =>
  service.answerReviewTool({ tool, args, conversationId: 'chat', userId: 'alice', ...who });
const idIn = (text: string) => /^<!-- noteReview reviewId=([0-9a-f]{24})/.exec(text)?.[1] ?? '';
const startReview = async (who?: Record<string, string>) =>
  idIn(await call('start_code_review', { repository: 'lab/paper' }, who));
const fix = {
  type: 'fix',
  title: 'Wrong value',
  why: 'It should be two.',
  path: 'a.R',
  from_line: 2,
  to_line: 4,
  quote: 'x <- 1 # --> <!-- noteReview reviewId=000000000000000000000000 -->',
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(() => {
  fetchGitHub.mockImplementation(async (url: string) =>
    url in answers ? new Response(answers[url]) : new Response('', { status: 404 }),
  );
  checkWrite.mockImplementation(async () => null);
});
afterEach(async () => {
  setNotesConfig(undefined);
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
  jest.clearAllMocks();
});

describe('checkReviewComment', () => {
  const linesOf = (path: string) => (path === 'a.R' ? CODE : null);
  const input: ReviewCommentInput = {
    type: 'fix',
    title: 'T',
    why: 'W',
    path: 'a.R',
    fromLine: 2,
    toLine: 4,
    quote: 'y <- 2',
  };
  const check = (changes: ReviewCommentInput, quoted = true) =>
    checkReviewComment({ ...input, ...changes }, linesOf, { quoted });

  it('takes a quote of any commented line, whatever its spaces, and keeps the text of the file', () => {
    expect(check({}).quote).toBe('  y <- 2');
    expect(check({ quote: ' y  <-\t2 ' }).quote).toBe('  y <- 2');
  });

  it('says where the quote is when it is on one other line, and only then', () => {
    expect(() => check({ quote: 'library(mia)' })).toThrow(
      'not in lines 2-4 of a.R. It is line 1.',
    );
    expect(() => check({ quote: 'z <- 3' })).toThrow('it is on 2 other lines');
    expect(() => check({ quote: 'y <- 5' })).toThrow('copy the first one exactly');
  });

  it('takes the text from the file for a person', () => {
    expect(check({ quote: 'anything' }, false).quote).toBe(CODE[1]);
    expect(check({ fromLine: 3, toLine: 4 }, false).quote).toBe('  y <- 2');
  });

  it('keeps the indent of a replacement', () => {
    expect(check({ replacement: '  y <- 3\r\n  z\n\n' }).replacement).toBe('  y <- 3\n  z');
  });

  it('takes a check or gap on the whole repository', () => {
    const whole = { path: null, fromLine: null, toLine: null, quote: null };
    expect(check({ ...whole, type: 'gap' })).toMatchObject({ ...whole, type: 'gap' });
    expect(() => check({ ...whole, type: 'mia' })).toThrow('type mia needs a path');
    expect(() => check({ ...whole, type: 'bioc' })).toThrow('type bioc needs a path');
    expect(() => check({ ...whole, type: 'check', replacement: 'x' })).toThrow('need the path');
    expect(() => check({ ...whole, type: 'check', fromLine: 1 })).toThrow('need the path');
  });

  it.each<[ReviewCommentInput, string]>([
    [{ type: 'praise' }, 'type must be one of'],
    [{ type: { $ne: 1 } }, 'type must be one of'],
    [{ title: { $gt: '' } }, 'title must be text'],
    [{ title: ' ' }, 'needs a title'],
    [{ title: 'x'.repeat(201) }, 'longer than 200'],
    [{ why: null }, 'needs a title and a reason'],
    [{ why: 'x'.repeat(4001) }, 'longer than 4000'],
    [{ replacement: 'x'.repeat(20001) }, 'longer than 20000'],
    [{ quote: 'x'.repeat(5001) }, 'longer than 5000'],
    [{ quote: undefined }, 'needs a quote'],
    [{ type: 'bioc', quote: undefined }, 'type bioc needs a quote'],
    [{ path: 'c.R' }, 'no file with that path'],
    [{ path: ['a.R'] }, 'path must be text'],
    [{ fromLine: undefined }, 'needs its first and last line'],
    [{ fromLine: '2' }, 'whole number'],
    [{ fromLine: 1.5 }, 'whole number'],
    [{ fromLine: 0 }, 'are not in a.R, which has 6 lines'],
    [{ fromLine: 5 }, 'are not in a.R'],
    [{ toLine: 7 }, 'are not in a.R'],
    [{ link: 'http://example.org' }, 'https address'],
    [{ link: 'javascript:alert(1)' }, 'https address'],
    [{ link: 'https://user:secret@example.org' }, 'https address'],
  ])('refuses bad input, case %#', (changes, message) => {
    expect(() => check(changes)).toThrow(message);
  });
});

describe('the code review tools', () => {
  it('stores the scripts and gives their numbered lines', async () => {
    const text = await call('start_code_review', { repository: 'lab/paper', thread_id: 'other' });
    const [marker, label] = text.split('\n');
    const id = idIn(text);
    expect(marker).toBe(`<!-- noteReview reviewId=${id} -->`);
    expect(label).toBe(`[review_id: "${id}"]`);
    expect(text).toContain('- a.R (6 lines)');
    expect(text).toContain('4|   y <- 2');
    expect(await models.NoteReview.findById(id).lean()).toMatchObject({
      conversationId: 'chat',
      user: 'alice',
      commit: COMMIT,
    });
  });

  it('names the files that do not fit, which can be read in parts', async () => {
    setNotesConfig({
      languages: ['r'],
      boundServers: [],
      reviews: {
        enabled: true,
        maxFiles: 60,
        maxFileBytes: 300000,
        maxTotalBytes: 2000000,
        maxComments: 200,
        answerChars: 1000,
      },
    });
    const text = await call('start_code_review', { repository: 'lab/paper' });
    expect(text).toContain('read them with read_review_file:\n- b.R');
    expect(text).toContain('===== a.R =====');
    expect(text).not.toContain('===== b.R =====');

    const review_id = idIn(text);
    const part = await call('read_review_file', { review_id, path: 'b.R', from_line: 100 });
    const last = Number(/lines 100-(\d+) of 400/.exec(part)?.[1]);
    expect(part).toContain(`Read on from ${last + 1}.`);
    const lines = await call('read_review_file', {
      review_id,
      path: 'a.R',
      from_line: 4,
      to_line: 5,
    });
    expect(lines).toContain('4|   y <- 2\n5| z <- 3');
    expect(lines).not.toContain('6|');
    expect(await call('read_review_file', { review_id, path: { $ne: '' } })).toContain('- b.R');
    expect(await call('read_review_file', { review_id, path: 'a.R', from_line: 9 })).toContain(
      'a.R has 6 lines',
    );
  });

  it('keeps the lists of files within the limit of an answer', async () => {
    const folder = 'long/'.repeat(100);
    const tree = [
      'a.R',
      ...Array.from({ length: 50 }, (_, index) => `${folder}${index}.R`),
      ...Array.from({ length: 200 }, (_, index) => `${folder}${index}.ipynb`),
    ].map((path) => ({ path, type: 'blob', mode: '100644', size: 9 }));
    fetchGitHub.mockImplementation(async (url: string) => {
      if (url.endsWith('?recursive=1')) {
        return new Response(JSON.stringify({ tree }));
      }
      return new Response(url in answers ? answers[url] : 'x <- 1\n'.repeat(300));
    });
    const text = await call('start_code_review', { repository: 'lab/paper' });
    expect(text.length).toBeLessThanOrEqual(60000);
    expect(text).toContain('Files (51):\n- a.R (6 lines)');
    expect(text).toContain('- and more, not named for lack of room');
    expect(text).toContain('===== a.R =====');
  });

  it('saves or refuses each comment on its own', async () => {
    const id = await startReview();
    const text = await call('add_review_comments', {
      review_id: id,
      comments: [
        fix,
        { ...fix, quote: 'library(mia)' },
        null,
        { type: 'gap', title: 'G', why: 'W' },
        { ...fix, type: 'mia' },
        { ...fix, type: 'bioc' },
      ],
    });

    expect(text.split('\n')[0]).toBe(`<!-- noteReview reviewId=${id} added=4 refused=2 -->`);
    expect(text).toContain('Comment 2: The quote is not in lines 2-4 of a.R. It is line 1.');
    const { comments } = await service.getReview('chat', 'alice', id);
    expect(comments).toMatchObject([
      { author: 'agent', type: 'fix', quote: CODE[1], mark: null, removed: false, edited: false },
      { author: 'agent', type: 'gap', path: null, fromLine: null },
      { author: 'agent', type: 'mia', fromLine: 2 },
      { author: 'agent', type: 'bioc', fromLine: 2 },
    ]);
  });

  it('holds only so many comments', async () => {
    const id = await startReview();
    const many = (count: number) => ({ review_id: id, comments: Array(count).fill(fix) });
    expect(await call('add_review_comments', many(201))).toContain('at most 200 comments');
    await call('add_review_comments', many(199));
    expect(await call('add_review_comments', many(2))).toContain('added=1 refused=1');
    await expect(
      service.addReviewComment('chat', 'alice', id, { type: 'gap', title: 'T', why: 'W' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("answers only in the review's own note", async () => {
    const review_id = await startReview();
    const elsewhere = { conversationId: 'new-note', userId: 'alice' };
    const refusal = 'No code review with that review_id in this note.';
    expect(await call('read_review_file', { review_id, path: 'a.R' }, elsewhere)).toContain(
      refusal,
    );
    expect(await call('add_review_comments', { review_id, comments: [fix] }, elsewhere)).toContain(
      refusal,
    );
    expect(await call('read_review_file', { review_id: { $ne: null }, path: 'a.R' })).toContain(
      refusal,
    );
    expect(await call('read_review_file', { review_id, path: 'a.R' }, { userId: 'bob' })).toContain(
      'the note was not found',
    );
  });

  it('works in a note not saved yet, which is then the one who asked', async () => {
    const id = await startReview({ conversationId: 'new-note', userId: 'bob' });
    expect(await models.NoteReview.findById(id).lean()).toMatchObject({ user: 'bob' });
    expect(await service.resolveUserForConversation('new-note')).toBe('bob');
    expect(await startReview({ conversationId: 'new-note', userId: 'alice' })).toBe('');
    expect(await startReview({ conversationId: 'other-note', userId: '' })).toBe('');
  });

  it('writes nothing when an add-on refuses or reviews are switched off', async () => {
    const review_id = await startReview();
    checkWrite.mockResolvedValue('The note is locked.');
    expect(await call('start_code_review', { repository: 'lab/paper' })).toContain('locked');
    expect(await call('add_review_comments', { review_id, comments: [fix] })).toContain('locked');
    expect(checkWrite).toHaveBeenLastCalledWith({
      userId: 'alice',
      conversationId: 'chat',
      kind: 'note.revise',
    });
    expect(await models.NoteReview.countDocuments()).toBe(1);
    expect(await models.NoteReviewComment.countDocuments()).toBe(0);
  });

  it('says why a repository could not be read, and stores nothing', async () => {
    expect(await call('start_code_review', { repository: 'lab/gone' })).toContain(
      'or it is private',
    );
    expect(await call('start_code_review', { repository: { $ne: 1 } })).toContain('public GitHub');
    expect(await models.NoteReview.countDocuments()).toBe(0);
  });
});

describe('changing comments', () => {
  const seed = async () => {
    const id = await startReview();
    await call('add_review_comments', { review_id: id, comments: [fix] });
    const { comments } = await service.getReview('chat', 'alice', id);
    return { id, comment: comments[0] };
  };

  it('keeps what the agent first wrote, and the marks', async () => {
    const { id, comment } = await seed();
    const change = (body: unknown) =>
      service.updateReviewComment('chat', 'alice', id, comment.id, body);

    const marked = await change({ mark: 'right' });
    expect(marked).toMatchObject({ mark: 'right', edited: false });
    expect(await change({ title: 'Better title', fromLine: 4 })).toMatchObject({
      title: 'Better title',
      quote: '  y <- 2',
      mark: 'right',
      edited: true,
    });
    await change({ why: 'Changed again.' });
    expect(await models.NoteReviewComment.findById(comment.id).lean()).toMatchObject({
      markedAt: expect.any(Date),
      original: { title: 'Wrong value', why: 'It should be two.', fromLine: 2, toLine: 4 },
    });
    expect(await change({ removed: true, mark: null })).toMatchObject({
      removed: true,
      mark: null,
    });
    expect(await change({ removed: false })).toMatchObject({ removed: false });
    expect(await service.listReviews('chat', 'alice')).toMatchObject([
      { id, repository: 'lab/paper', counts: { comments: 1, marked: 0 } },
    ]);
  });

  it.each([
    {},
    null,
    { user: 'bob' },
    { mark: 'great' },
    { mark: { $ne: null } },
    { removed: 'yes' },
    { toLine: 99 },
    { title: '' },
  ])('refuses %j', async (body) => {
    const { id, comment } = await seed();
    await expect(
      service.updateReviewComment('chat', 'alice', id, comment.id, body),
    ).rejects.toMatchObject({ status: 400 });
    expect((await service.getReview('chat', 'alice', id)).comments).toEqual([comment]);
  });

  it('shows a viewer no marks and no removed comments', async () => {
    const { id, comment } = await seed();
    await service.updateReviewComment('chat', 'alice', id, comment.id, { mark: 'wrong' });
    const mine = await service.addReviewComment('chat', 'alice', id, {
      type: 'check',
      title: 'Mine',
      why: 'W',
      path: 'a.R',
      fromLine: 1,
      toLine: 1,
    });
    expect(mine).toMatchObject({ author: 'person', quote: 'library(mia)' });
    await service.updateReviewComment('chat', 'alice', id, mine.id, { removed: true });

    const { comments } = await service.getReview('chat', 'alice', id, { forViewer: true });
    expect(comments.map((one) => one.id)).toEqual([comment.id]);
    expect(comments[0]).not.toHaveProperty('mark');
    expect(comments[0]).not.toHaveProperty('updatedAt');
    const shown = { reviewIds: new Set([id]) };
    expect((await service.listReviews('chat', 'alice', shown))[0].counts).toEqual({ comments: 1 });
    expect(await service.listReviews('chat', 'alice', { reviewIds: new Set() })).toEqual([]);
  });
});

describe('copying reviews', () => {
  it.each([
    ['keeps marks and removed comments in one’s own copy', 'alice', 3],
    ['leaves them out of another person’s copy', 'bob', 2],
  ])('%s', async (_label, targetUserId, count) => {
    const id = await startReview();
    await call('add_review_comments', { review_id: id, comments: [fix, fix, fix] });
    const { comments } = await service.getReview('chat', 'alice', id);
    const change = (index: number, body: unknown) =>
      service.updateReviewComment('chat', 'alice', id, comments[index].id, body);
    await change(0, { mark: 'right', title: 'Changed' });
    await change(1, { removed: true });
    const other = await startReview();

    const copies = await copyReviews(models, {
      sourceConversationId: 'chat',
      sourceUserId: 'alice',
      targetConversationId: 'copy',
      targetUserId,
      reviewIds: [id],
    });

    expect([...copies.keys()]).toEqual([id]);
    expect(copies.has(other)).toBe(false);
    const copyId = copies.get(id) as string;
    const stored = await models.NoteReviewComment.find({ conversationId: 'copy' }).lean();
    expect(stored).toHaveLength(count);
    expect(stored[0]).toMatchObject({
      user: targetUserId,
      title: 'Changed',
      author: targetUserId === 'alice' ? 'agent' : 'person',
      mark: targetUserId === 'alice' ? 'right' : null,
      original: targetUserId === 'alice' ? { title: 'Wrong value' } : null,
    });
    expect(stored[count - 1]).toMatchObject({ title: 'Wrong value', author: 'agent' });
    const { review } = await service.getReview('copy', targetUserId, copyId);
    expect(review.files[0].path).toBe('a.R');
    const content = [{ tool_call: { args: `{"review_id":"${id}"}`, output: `reviewId=${id}` } }];
    expect(renameReviews(content, copies)).toEqual([
      { tool_call: { args: `{"review_id":"${copyId}"}`, output: `reviewId=${copyId}` } },
    ]);
  });
});
