const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('@librechat/api', () => ({ emitNoteEvent: jest.fn() }));
jest.mock('./engineClient', () => ({
  checkEngineHealth: jest.fn(async () => null),
  deleteNoteFolder: jest.fn(),
  deleteUserReportFolders: jest.fn(),
}));

const { emitNoteEvent } = require('@librechat/api');
const { checkEngineHealth, deleteNoteFolder, deleteUserReportFolders } = require('./engineClient');
const {
  NoteCell,
  NoteCellRevision,
  NoteCellExecution,
  NoteExecutionArtifact,
  NoteExecutionEvent,
  NoteReview,
  NoteReviewComment,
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

/** One run of one cell, with an output and an event, and one code review with a comment. */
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
  const review = await NoteReview.create({
    conversationId,
    user,
    repository: 'lab/paper',
    url: 'https://github.com/lab/paper',
    ref: 'HEAD',
    commit: 'a'.repeat(40),
  });
  await NoteReviewComment.create({
    reviewId: review._id,
    conversationId,
    user,
    author: 'agent',
    type: 'gap',
    title: 'T',
    why: 'W',
  });
}

async function counts() {
  const models = [
    NoteCell,
    NoteCellRevision,
    NoteCellExecution,
    NoteExecutionArtifact,
    NoteExecutionEvent,
    NoteReview,
    NoteReviewComment,
  ];
  return Promise.all(models.map((model) => model.countDocuments()));
}

/** The notes add-ons were told are deleted, whose they were and whether their files are left. */
const deletedNotes = () =>
  emitNoteEvent.mock.calls
    .map(([event, { userId, conversationId, filesLeft }]) =>
      [event, userId, conversationId, filesLeft && 'files left'].filter(Boolean).join(' '),
    )
    .sort();

describe('deleteNoteData', () => {
  it('removes the deleted notes’ cells, runs, outputs, code reviews and folders, and nothing else', async () => {
    await noteWithACell('alice', 'note-a');
    await noteWithACell('alice', 'note-b');
    await noteWithACell('bob', 'note-c');

    await deleteNoteData('alice', ['note-a', 'note-never-ran']);

    expect(deleteNoteFolder.mock.calls.map(([id]) => id).sort()).toEqual([
      'note-a',
      'note-never-ran',
    ]);
    expect(deletedNotes()).toEqual([
      'note.deleted alice note-a',
      'note.deleted alice note-never-ran',
    ]);
    expect(await counts()).toEqual([2, 2, 2, 2, 2, 2, 2]);
    expect(await NoteReview.exists({ conversationId: 'note-a' })).toBeNull();
    expect(await NoteCell.exists({ conversationId: 'note-a' })).toBeNull();
    expect(await NoteCell.exists({ conversationId: 'note-b' })).not.toBeNull();
  });

  it('does not remove another user’s note given its id', async () => {
    await noteWithACell('bob', 'note-a');
    await mongoose.models.Conversation.create({ user: 'bob', conversationId: 'note-b' });

    await deleteNoteData('alice', ['note-a', 'note-b']);

    expect(deleteNoteFolder).not.toHaveBeenCalled();
    expect(emitNoteEvent).not.toHaveBeenCalled();
    expect(await counts()).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });

  it('keeps the records of cells, not the reviews, when the engine cannot delete a folder', async () => {
    await noteWithACell('alice', 'note-a');
    deleteNoteFolder.mockRejectedValueOnce(new Error('engine down'));

    await expect(deleteNoteData('alice', ['note-a'])).rejects.toThrow('engine down');

    expect(await counts()).toEqual([1, 1, 1, 1, 1, 0, 0]);
  });

  it('goes on after a folder the engine could not remove, and tells of every note', async () => {
    deleteNoteFolder.mockResolvedValueOnce().mockRejectedValueOnce(new Error('took too long'));

    await expect(deleteNoteData('alice', ['note-a', 'note-b', 'note-c'])).rejects.toThrow(
      'took too long',
    );

    expect(deleteNoteFolder.mock.calls.map(([id]) => id)).toEqual(['note-a', 'note-b', 'note-c']);
    expect(deletedNotes()).toEqual([
      'note.deleted alice note-a',
      'note.deleted alice note-b files left',
      'note.deleted alice note-c',
    ]);
  });

  it('asks an engine that no longer answers only once, and still tells of every note', async () => {
    deleteNoteFolder.mockRejectedValueOnce(new Error('engine down'));
    checkEngineHealth.mockResolvedValueOnce('ECONNREFUSED');

    await expect(deleteNoteData('alice', ['note-a', 'note-b'])).rejects.toThrow('engine down');

    expect(deleteNoteFolder).toHaveBeenCalledTimes(1);
    expect(deletedNotes()).toEqual([
      'note.deleted alice note-a files left',
      'note.deleted alice note-b files left',
    ]);
  });

  it('tells of no note for an id the user made up, but of one with cells of theirs', async () => {
    await deleteNoteData('alice', ['made-up'], { found: false });
    expect(emitNoteEvent).not.toHaveBeenCalled();

    await noteWithACell('alice', 'note-a');
    await deleteNoteData('alice', ['note-a'], { found: false });
    await deleteNoteData('alice', ['note-a'], { found: false });
    expect(deletedNotes()).toEqual(['note.deleted alice note-a']);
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
    expect(deletedNotes()).toEqual([
      'note.deleted alice note-a',
      'note.deleted alice note-uploads-only',
    ]);
    expect(deleteUserReportFolders).toHaveBeenCalledWith('alice');
    expect(await counts()).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(await NoteCell.exists({ user: 'alice' })).toBeNull();
  });

  it('tells of a note whose folder stayed only once a second attempt removed it', async () => {
    await noteWithACell('alice', 'note-a');
    await mongoose.models.Conversation.create({ user: 'alice', conversationId: 'note-a' });
    deleteNoteFolder.mockRejectedValueOnce(new Error('engine down'));

    await expect(deleteAccountNoteData('alice')).rejects.toThrow('engine down');
    expect(emitNoteEvent).not.toHaveBeenCalled();
    expect(deleteUserReportFolders).not.toHaveBeenCalled();

    await deleteAccountNoteData('alice');
    expect(deletedNotes()).toEqual(['note.deleted alice note-a']);
  });
});
