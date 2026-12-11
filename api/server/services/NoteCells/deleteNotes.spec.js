const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('./engineClient', () => ({
  deleteNoteFolder: jest.fn(),
  deleteUserReportFolders: jest.fn(),
}));

const { deleteNoteFolder, deleteUserReportFolders } = require('./engineClient');
const {
  NoteCell,
  NoteCellRevision,
  NoteCellExecution,
  NoteExecutionArtifact,
  NoteExecutionEvent,
} = require('./models');
const { deleteNoteData, deleteAccountNoteData } = require('./deleteNotes');

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30_000 } });
  await mongoose.connect(mongoServer.getUri());
  if (!mongoose.models.Conversation) {
    mongoose.model(
      'Conversation',
      new mongoose.Schema({ conversationId: String, user: String }, { strict: false }),
    );
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await Promise.all(
    Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})),
  );
});

/** One run of one cell, with an output and an event. */
async function noteWithACell(user, conversationId) {
  const cell = await NoteCell.create({ user, conversationId });
  const revision = await NoteCellRevision.create({
    cellId: cell._id,
    conversationId,
    user,
    revision: 1,
    content: 'summary(1)',
  });
  const execution = await NoteCellExecution.create({
    cellId: cell._id,
    revisionId: revision._id,
    conversationId,
    user,
    stdout: 'output',
  });
  await NoteExecutionArtifact.create({
    executionId: execution._id,
    conversationId,
    user,
    artifactType: 'plot',
    relativePath: 'runs/1/plot.png',
  });
  await NoteExecutionEvent.create({
    executionId: execution._id,
    conversationId,
    sequence: 1,
    eventType: 'finished',
  });
}

async function counts() {
  const models = [
    NoteCell,
    NoteCellRevision,
    NoteCellExecution,
    NoteExecutionArtifact,
    NoteExecutionEvent,
  ];
  return Promise.all(models.map((model) => model.countDocuments()));
}

describe('deleteNoteData', () => {
  it('removes the deleted notes’ cells, runs, outputs and folders, and nothing else', async () => {
    await noteWithACell('alice', 'note-a');
    await noteWithACell('alice', 'note-b');
    await noteWithACell('bob', 'note-c');

    await deleteNoteData('alice', ['note-a', 'note-never-ran']);

    expect(deleteNoteFolder.mock.calls.map(([id]) => id).sort()).toEqual([
      'note-a',
      'note-never-ran',
    ]);
    expect(await counts()).toEqual([2, 2, 2, 2, 2]);
    expect(await NoteCell.exists({ conversationId: 'note-a' })).toBeNull();
    expect(await NoteCell.exists({ conversationId: 'note-b' })).not.toBeNull();
  });

  it('does not remove another user’s note given its id', async () => {
    await noteWithACell('bob', 'note-a');
    await mongoose.models.Conversation.create({ user: 'bob', conversationId: 'note-b' });

    await deleteNoteData('alice', ['note-a', 'note-b']);

    expect(deleteNoteFolder).not.toHaveBeenCalled();
    expect(await counts()).toEqual([1, 1, 1, 1, 1]);
  });

  it('keeps the records when the engine cannot delete a folder, for a second attempt', async () => {
    await noteWithACell('alice', 'note-a');
    deleteNoteFolder.mockRejectedValueOnce(new Error('engine down'));

    await expect(deleteNoteData('alice', ['note-a'])).rejects.toThrow('engine down');

    expect(await counts()).toEqual([1, 1, 1, 1, 1]);
  });
});

describe('deleteAccountNoteData', () => {
  it('removes every note of the account, also ones without cells, and its Reports folders', async () => {
    await noteWithACell('alice', 'note-a');
    await noteWithACell('bob', 'note-c');
    await mongoose.models.Conversation.create([
      { user: 'alice', conversationId: 'note-uploads-only' },
      { user: 'bob', conversationId: 'note-c' },
    ]);

    await deleteAccountNoteData('alice');

    expect(deleteNoteFolder.mock.calls.map(([id]) => id).sort()).toEqual([
      'note-a',
      'note-uploads-only',
    ]);
    expect(deleteUserReportFolders).toHaveBeenCalledWith('alice');
    expect(await counts()).toEqual([1, 1, 1, 1, 1]);
    expect(await NoteCell.exists({ user: 'alice' })).toBeNull();
  });
});
