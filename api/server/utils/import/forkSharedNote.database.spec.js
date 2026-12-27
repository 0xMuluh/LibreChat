const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Constants, ForkOptions } = require('librechat-data-provider');
const { createModels } = require('@librechat/data-schemas');

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({ interfaceConfig: {} }),
  getEndpointsConfig: jest.fn().mockResolvedValue({ openAI: { userProvide: false } }),
}));
jest.mock('~/server/controllers/ModelController', () => ({
  getModelsConfig: jest.fn().mockResolvedValue({ openAI: ['gpt-4o'] }),
}));
jest.mock('~/server/services/NoteCells/engineClient', () => ({
  copyNoteFiles: jest.fn().mockResolvedValue({ copied: true }),
  noteDataFileOwner: jest.fn().mockResolvedValue('self'),
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  emitNoteEvent: jest.fn(),
}));

createModels(mongoose);
const models = require('~/server/services/NoteCells/models');
const { emitNoteEvent } = require('@librechat/api');
const { copyNoteFiles, noteDataFileOwner } = require('~/server/services/NoteCells/engineClient');
const { cloneNoteConversation } = require('~/server/services/NoteCells/cloneNoteConversation');
const { getProjectChatSnapshot } = require('~/models');
const { forkConversation, forkSharedConversation } = require('./fork');

const owner = '65a1b2c3d4e5f6a7b8c9d0e1';
const viewer = '65a1b2c3d4e5f6a7b8c9d0e2';
const conversationId = 'convo-private';
const id = () => new mongoose.Types.ObjectId();
const ids = { shown: id(), running: id(), later: id(), loose: id() };

const savedAt = new Date('2026-12-01T10:00:00.900Z');

/** A cell with one run, which made a figure and saved `saved`. */
async function seedCell(cellId, blockKey, { saved = [], messageId = null } = {}) {
  const revisionId = id();
  const executionId = id();
  const engineRunDir = `runs/${blockKey}`;
  await models.NoteCellRevision.create({
    _id: revisionId,
    cellId,
    conversationId,
    user: owner,
    revision: 1,
    content: `code for ${blockKey}`,
  });
  await models.NoteCellExecution.create({
    _id: executionId,
    cellId,
    revisionId,
    conversationId,
    user: owner,
    status: 'completed',
    engineRunDir,
    markdown: `![](http://engine/projects/${conversationId}/${engineRunDir}/plots/1.png)`,
  });
  for (const [artifactType, relativePath] of [
    ['plot', `${engineRunDir}/plots/1.png`],
    ...saved.map((path) => ['file', path]),
  ]) {
    await models.NoteExecutionArtifact.create({
      executionId,
      conversationId,
      user: owner,
      artifactType,
      relativePath,
      byteSize: 7,
      modifiedAt: savedAt,
    });
  }
  await models.NoteCell.create({
    _id: cellId,
    conversationId,
    user: owner,
    messageId,
    blockKey,
    latestRevisionId: revisionId,
    latestExecutionId: executionId,
  });
}

const toolCall = (callId, cellId) => ({
  type: 'tool_call',
  tool_call: {
    id: callId,
    name: 'execute_r_cell',
    args: '{"code":"1"}',
    ...(cellId && {
      output: `<!-- noteCell cellId=${cellId} executionId=e status=completed -->\n[cell_id: "${cellId}"]`,
    }),
  },
});

/** Two turns; the share stops after the first answer. */
async function seedNote() {
  const messages = await mongoose.models.Message.insertMany(
    [
      {
        messageId: 'u1',
        parentMessageId: Constants.NO_PARENT,
        isCreatedByUser: true,
        text: 'q1',
        files: [{ file_id: 'f-counts' }],
      },
      {
        messageId: 'a1',
        parentMessageId: 'u1',
        isCreatedByUser: false,
        text: '',
        content: [toolCall('call_shown', ids.shown), toolCall('call_running')],
      },
      {
        messageId: 'u2',
        parentMessageId: 'a1',
        isCreatedByUser: true,
        text: 'q2',
        files: [{ file_id: 'f-later' }],
      },
      {
        messageId: 'a2',
        parentMessageId: 'u2',
        isCreatedByUser: false,
        text: '',
        content: [toolCall('call_later', ids.later)],
      },
    ].map((message) => ({ ...message, conversationId, user: owner })),
  );
  const share = (shareId, snapshotFiles) => ({
    shareId,
    conversationId,
    user: owner,
    title: 'Shared note',
    targetMessageId: 'a1',
    snapshotFiles,
    messages: messages.map((message) => message._id),
  });
  await mongoose.models.SharedLink.create([share('share-files', true), share('share-bare', false)]);
  await upload('counts');
  await upload('later');
  await seedCell(ids.shown, 'tool-call_shown', {
    saved: ['results/table.csv', 'results/model.rds', 'data/clean.csv'],
  });
  await seedCell(ids.running, 'tool-call_running');
  await seedCell(ids.later, 'tool-call_later', {
    saved: ['results/later.csv', 'results/model.rds'],
  });
  await seedCell(ids.loose, 'composer-1');
}

/** Leaves the note with nothing but what the share shows, and a cell that never ran. */
async function dropTheRest() {
  await mongoose.models.Message.deleteMany({ messageId: { $in: ['u2', 'a2'] } });
  await models.NoteCell.deleteOne({ _id: ids.later });
  await models.NoteCell.updateOne({ _id: ids.loose }, { latestExecutionId: null });
}

/** A question after the shared answer, which the share does not show. */
const laterQuestion = (file) =>
  mongoose.models.Message.create({
    messageId: 'u3',
    parentMessageId: 'a1',
    isCreatedByUser: true,
    text: 'q3',
    files: [file],
    conversationId,
    user: owner,
  });

const upload = (name, fields) =>
  mongoose.models.File.create({
    file_id: `f-${name}`,
    user: owner,
    filename: `${name}.csv`,
    filepath: `/uploads/${name}.csv`,
    object: 'file',
    type: 'text/csv',
    bytes: 1,
    ...fields,
  });

/** What the engine was asked to copy, in a fixed order. */
function copyRequest() {
  expect(copyNoteFiles).toHaveBeenCalledTimes(1);
  const [source, target, { includeData, only, shared }] = copyNoteFiles.mock.calls[0];
  expect(source).toBe(conversationId);
  return {
    target,
    includeData,
    shared,
    only: only && {
      runs: only.runs.toSorted(),
      files: only.files.toSorted(),
      saved: only.saved.toSorted((a, b) => a.path.localeCompare(b.path)),
    },
  };
}
const shownRuns = ['runs/tool-call_running', 'runs/tool-call_shown'];
const shownUploads = ['data/counts.csv'];
/** What the shown run saved, as it left it; the engine leaves out what was written over since. */
const shownSaved = ['data/clean.csv', 'results/model.rds', 'results/table.csv'].map((path) => ({
  path,
  bytes: 7,
  modified: 1796119200,
}));
const searchLogs = ['.omicsbase/knowledge-lookups.jsonl', '.omicsbase/literature-lookups.jsonl'];

const copiedCells = (target) =>
  models.NoteCell.find({ conversationId: target }).sort({ blockKey: 1 }).lean();
const copiedArtifacts = (target) =>
  models.NoteExecutionArtifact.countDocuments({ conversationId: target });

describe('forking a shared note copies only what the share shows', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    jest.clearAllMocks();
    await seedNote();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('copies the referenced cells with their runs and figures', async () => {
    const result = await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });
    const target = result.conversation.conversationId;

    const cells = await copiedCells(target);
    expect(cells.map((cell) => cell.blockKey)).toEqual(['tool-call_running', 'tool-call_shown']);
    expect(cells.every((cell) => cell.user === viewer)).toBe(true);
    expect(await copiedArtifacts(target)).toBe(5);

    // The copied tool output points at the copied cell, not the owner's.
    const answer = await mongoose.models.Message.findOne({
      conversationId: target,
      isCreatedByUser: false,
    }).lean();
    const shownCopy = cells.find((cell) => cell.blockKey === 'tool-call_shown');
    expect(answer.content[0].tool_call.output).toContain(String(shownCopy._id));
  });

  it('copies the whole folder, with the R session, when the share shows the whole note', async () => {
    await dropTheRest();
    const result = await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });
    const target = result.conversation.conversationId;

    expect(copyRequest()).toEqual({ target, includeData: true, shared: true, only: undefined });
    expect(await copiedCells(target)).toHaveLength(2);
  });

  it.each([
    ['a cell added by hand', () => seedCell(id(), 'composer-2')],
    ["another user's cell", () => models.NoteCell.updateOne({}, { user: 'someone-else' })],
    ['an upload no message has', () => upload('draft', { conversationId })],
    [
      'an upload its owner deleted',
      () =>
        mongoose.models.File.updateOne(
          { file_id: 'f-counts' },
          { $set: { trashedAt: new Date() } },
        ),
    ],
    ['a later message with an upload', () => laterQuestion({ file_id: 'f-later' })],
    ['a later upload deleted for good', () => laterQuestion({ file_id: 'f-gone' })],
    [
      'a later upload named without its id, as in a note continued from a share',
      () => laterQuestion({ filename: 'gone.csv' }),
    ],
  ])('copies only what the share shows when the note also holds %s', async (_label, add) => {
    await dropTheRest();
    await add();
    await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    const { only } = copyRequest();
    expect(shownRuns).toEqual(expect.arrayContaining(only.runs));
    expect(shownUploads).toEqual(expect.arrayContaining(only.files));
    expect(shownSaved).toEqual(expect.arrayContaining(only.saved));
  });

  it('copies no data and no figures when the share leaves out the files', async () => {
    const result = await forkSharedConversation({ shareId: 'share-bare', requestUserId: viewer });
    const target = result.conversation.conversationId;

    expect(await copiedCells(target)).toHaveLength(2);
    expect(await copiedArtifacts(target)).toBe(0);
    expect(copyRequest()).toEqual({
      target,
      includeData: false,
      shared: true,
      only: { runs: shownRuns, files: [], saved: [] },
    });
  });

  it('copies only the runs when the share leaves out the files of a note it shows whole', async () => {
    await dropTheRest();
    await forkSharedConversation({ shareId: 'share-bare', requestUserId: viewer });

    expect(copyRequest().only).toEqual({ runs: shownRuns, files: [], saved: [] });
  });

  it('asks for the shown runs, the files they saved and the shown uploads only', async () => {
    const result = await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    expect(copyRequest()).toEqual({
      target: result.conversation.conversationId,
      includeData: true,
      shared: true,
      only: { runs: shownRuns, files: shownUploads, saved: shownSaved },
    });
    expect(noteDataFileOwner).toHaveBeenCalledWith(conversationId, 'counts.csv', 'f-counts');
  });

  it("leaves out an upload whose name holds another upload's file", async () => {
    noteDataFileOwner.mockResolvedValueOnce('other');
    await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    expect(copyRequest().only.files).toEqual([]);
  });

  it('leaves out an upload that a cell the share does not show has written over', async () => {
    const { latestExecutionId } = await models.NoteCell.findOne({ _id: ids.later });
    await models.NoteExecutionArtifact.updateOne(
      { executionId: latestExecutionId, relativePath: 'results/later.csv' },
      { relativePath: 'data/counts.csv' },
    );
    await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    expect(copyRequest().only.files).toEqual([]);
  });

  it('asks for nothing when the shared messages show no cell and no file', async () => {
    await mongoose.models.Message.updateMany({}, { $set: { files: [], content: [] } });
    await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    expect(copyNoteFiles).not.toHaveBeenCalled();
  });

  it('asks for nothing when the link names no owner', async () => {
    await mongoose.models.SharedLink.updateMany({}, { $unset: { user: 1 } });
    await models.NoteCell.deleteMany({});
    await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    expect(copyNoteFiles).not.toHaveBeenCalled();
  });

  it('names the copy, not the shared note or its link, in the addresses of figures', async () => {
    const quote = (note) =>
      `![](http://engine/projects/${note}/runs/cell_1/plots/1.png) /api/share/share-files/files/1`;
    await mongoose.models.Message.updateOne(
      { messageId: 'a1' },
      { text: quote(conversationId), 'content.1.tool_call.output': quote(conversationId) },
    );
    const result = await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });
    const target = result.conversation.conversationId;

    const answer = await mongoose.models.Message.findOne({
      conversationId: target,
      isCreatedByUser: false,
    }).lean();
    expect(answer.text).toBe(quote(target));
    expect(answer.content[1].tool_call.output).toBe(quote(target));

    const copied = await models.NoteCellExecution.find({ conversationId: target }).lean();
    expect(JSON.stringify(copied)).not.toContain(conversationId);
    expect(copied.map((run) => run.markdown).toSorted()).toEqual(
      shownRuns.map((run) => `![](http://engine/projects/${target}/${run}/plots/1.png)`),
    );
  });

  it('copies the shown code reviews without marks, and names the copy in the messages', async () => {
    const review = (user = owner) =>
      models.NoteReview.create({
        conversationId,
        user,
        repository: 'lab/paper',
        url: 'https://github.com/lab/paper',
        ref: 'HEAD',
        commit: 'a'.repeat(40),
        files: [{ path: 'a.R', language: 'r', content: 'x <- 1\n', lines: 1 }],
      });
    const [shown, hidden] = [await review(), await review()];
    const comment = (fields) => ({
      reviewId: shown._id,
      conversationId,
      user: owner,
      author: 'agent',
      type: 'gap',
      title: 'T',
      why: 'W',
      ...fields,
    });
    await models.NoteReviewComment.create([
      comment({ mark: 'right', markedAt: new Date() }),
      comment({ removed: true }),
      comment({ reviewId: hidden._id }),
    ]);
    // A note without cells, whose shared answer only started a review.
    await models.NoteCell.deleteMany({});
    await mongoose.models.Message.updateOne(
      { messageId: 'a1' },
      {
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: 'call_review',
              name: 'add_review_comments_mcp_notethreads',
              args: `{"review_id":"${shown._id}"}`,
              output: `<!-- noteReview reviewId=${shown._id} added=1 refused=0 -->`,
            },
          },
        ],
      },
    );

    const result = await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });
    const target = result.conversation.conversationId;

    const copies = await models.NoteReview.find({ conversationId: target }).lean();
    expect(copies).toMatchObject([{ user: viewer, files: [{ content: 'x <- 1\n' }] }]);
    const comments = await models.NoteReviewComment.find({ conversationId: target }).lean();
    expect(comments).toMatchObject([{ user: viewer, mark: null, markedAt: null }]);
    expect(String(comments[0].reviewId)).toBe(String(copies[0]._id));
    const answer = await mongoose.models.Message.findOne({
      conversationId: target,
      isCreatedByUser: false,
    }).lean();
    expect(JSON.stringify(answer.content)).toContain(`reviewId=${copies[0]._id}`);
    expect(JSON.stringify(answer.content)).not.toContain(String(shown._id));
  });

  it('copies the cells and runs of a note shared with a project', async () => {
    const projectId = String(id());
    const chatId = String(id());
    const messages = await mongoose.models.Message.find({ conversationId }).select('_id').lean();
    await mongoose.models.SharedLink.create({
      _id: chatId,
      projectId,
      author: owner,
      shareId: 'never-sent',
      conversationId,
      title: 'Shared note',
      targetMessageId: 'a1',
      snapshotFiles: true,
      messages: messages.map((message) => message._id),
    });
    const continueChat = (project) =>
      forkSharedConversation({
        shareId: chatId,
        projectId: project,
        requestUserId: viewer,
        loadSnapshot: (options) => getProjectChatSnapshot(projectId, chatId, options),
      });

    const result = await continueChat(projectId);
    const target = result.conversation.conversationId;
    expect((await copiedCells(target)).map((cell) => cell.blockKey)).toEqual([
      'tool-call_running',
      'tool-call_shown',
    ]);
    expect(copyRequest()).toEqual({
      target,
      includeData: true,
      shared: true,
      only: { runs: shownRuns, files: shownUploads, saved: shownSaved },
    });
    expect(emitNoteEvent).toHaveBeenCalledWith('note.forked', {
      sourceConversationId: conversationId,
      conversationId: target,
      userId: viewer,
    });

    // The row belongs to one project and is found through no other.
    const other = await continueChat(String(id()));
    expect(await copiedCells(other.conversation.conversationId)).toHaveLength(0);
  });

  it("copies no cell another user has put under the note's id", async () => {
    await models.NoteCell.updateOne({ _id: ids.running }, { user: 'someone-else' });
    const result = await forkSharedConversation({ shareId: 'share-files', requestUserId: viewer });

    const cells = await copiedCells(result.conversation.conversationId);
    expect(cells.map((cell) => cell.blockKey)).toEqual(['tool-call_shown']);
  });

  describe("a fork of one's own note", () => {
    const fork = async (targetMessageId, options) => {
      const result = await forkConversation({
        originalConvoId: conversationId,
        targetMessageId,
        requestUserId: owner,
        option: ForkOptions.DIRECT_PATH,
        ...options,
      });
      return result.conversation.conversationId;
    };

    beforeEach(async () => {
      await mongoose.models.Conversation.create({
        conversationId,
        user: owner,
        title: 'Mine',
        endpoint: 'openAI',
      });
    });

    it('at an earlier message takes the cells, runs and uploads up to it', async () => {
      // A code block of the answer that the page turned into a cell.
      await seedCell(id(), 'msg-a1-r', { messageId: 'a1' });
      const target = await fork('a1');

      const cells = await copiedCells(target);
      expect(cells.map((cell) => cell.blockKey)).toEqual([
        'msg-a1-r',
        'tool-call_running',
        'tool-call_shown',
      ]);
      expect(copyRequest()).toEqual({
        target,
        includeData: true,
        shared: false,
        only: {
          runs: ['runs/msg-a1-r', ...shownRuns],
          files: [...searchLogs, ...shownUploads],
          saved: shownSaved,
        },
      });
    });

    it('takes the uploads of a note continued from a share, whose messages name no file id', async () => {
      await mongoose.models.Message.updateOne(
        { messageId: 'u1' },
        { $set: { files: [{ filename: 'counts.csv' }] } },
      );
      await mongoose.models.File.deleteOne({ file_id: 'f-counts' });
      await fork('a1');

      expect(copyRequest().only.files).toEqual([...searchLogs, ...shownUploads]);
    });

    it('takes an upload of its messages that is in the trash', async () => {
      await mongoose.models.File.updateOne(
        { file_id: 'f-counts' },
        { $set: { trashedAt: new Date() } },
      );
      await fork('a1');

      expect(copyRequest().only.files).toEqual([...searchLogs, ...shownUploads]);
    });

    it('that starts at a later message keeps the data loaded before it', async () => {
      const target = await fork('u2', { splitAtTarget: true, latestMessageId: 'a2' });

      expect(await mongoose.models.Message.countDocuments({ conversationId: target })).toBe(2);
      expect(copyRequest()).toEqual({ target, includeData: true, shared: false, only: undefined });
    });

    it('takes the whole folder when the messages left out hold no run and no upload', async () => {
      await models.NoteCell.updateOne({ _id: ids.loose }, { latestExecutionId: null });
      await mongoose.models.Message.create({
        messageId: 'a3',
        parentMessageId: 'a2',
        isCreatedByUser: false,
        text: '',
        content: [toolCall('call_search')],
        conversationId,
        user: owner,
      });
      const target = await fork('a2');

      expect(await copiedCells(target)).toHaveLength(3);
      expect(copyRequest()).toEqual({ target, includeData: true, shared: false, only: undefined });
    });

    it('with every message takes the whole note, cells of no message too', async () => {
      const target = await fork('a2');

      expect(await copiedCells(target)).toHaveLength(4);
      expect(copyRequest()).toEqual({ target, includeData: true, shared: false, only: undefined });
    });
  });

  it('still copies every cell when the owner duplicates their own note', async () => {
    await cloneNoteConversation({
      sourceConversationId: conversationId,
      targetConversationId: 'owner-copy',
      targetUserId: owner,
    });

    expect(await copiedCells('owner-copy')).toHaveLength(4);
    expect(await copiedArtifacts('owner-copy')).toBe(9);
    expect(copyRequest()).toEqual({
      target: 'owner-copy',
      includeData: true,
      shared: false,
      only: undefined,
    });
  });

  it('tells add-ons of each fork, of a note with cells and of one without', async () => {
    await cloneNoteConversation({
      sourceConversationId: conversationId,
      targetConversationId: 'owner-copy',
      targetUserId: owner,
    });
    await cloneNoteConversation({
      sourceConversationId: 'no-cells',
      targetConversationId: 'plain-copy',
      targetUserId: viewer,
    });

    expect(emitNoteEvent.mock.calls).toEqual([
      [
        'note.forked',
        { sourceConversationId: conversationId, conversationId: 'owner-copy', userId: owner },
      ],
      [
        'note.forked',
        { sourceConversationId: 'no-cells', conversationId: 'plain-copy', userId: viewer },
      ],
    ]);
  });
});
