const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('./engineClient', () => ({
  noteHasDataFile: jest.fn(),
  uploadNoteDataFile: jest.fn(),
}));
jest.mock('~/models', () => ({
  getMessages: jest.fn(),
  getFiles: jest.fn(),
  updateFile: jest.fn(),
}));

const db = require('~/models');
const { noteHasDataFile, uploadNoteDataFile } = require('./engineClient');
const { bridgeFileToThread, bridgeConversationFiles } = require('./noteDataBridge');

describe('noteDataBridge', () => {
  let dir;
  /** Names in the note's data/ folder on the engine, mapped to the upload they came from. */
  let engine;

  function upload(file_id, filename, createdAt) {
    const filePath = path.join(dir, `${file_id}__${filename}`);
    fs.writeFileSync(filePath, file_id);
    return { file_id, filename, path: filePath, bytes: 10, createdAt: new Date(createdAt) };
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-bridge-'));
    engine = new Map();
    noteHasDataFile.mockImplementation(async (_note, name) => engine.has(name));
    uploadNoteDataFile.mockImplementation(async (_note, name, source) => {
      engine.set(name, fs.readFileSync(source, 'utf8'));
      return { bytes: 10 };
    });
    db.getMessages.mockResolvedValue([]);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the working copy of a file the note already has', async () => {
    const counts = upload('old', 'counts.csv', '2026-12-01');
    engine.set('counts.csv', 'edited by the analysis');
    db.getFiles.mockResolvedValue([counts]);

    const [bridged] = await bridgeConversationFiles('note1', 'owner');

    expect(bridged.workspacePath).toBe('data/counts.csv');
    expect(engine.get('counts.csv')).toBe('edited by the analysis');
    expect(uploadNoteDataFile).not.toHaveBeenCalled();
    expect(db.updateFile).not.toHaveBeenCalled();
  });

  it('gives a new upload sharing a name with a note file a name of its own', async () => {
    const old = upload('old', 'counts.csv', '2026-12-01');
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    engine.set('counts.csv', 'old');
    db.getFiles.mockResolvedValue([corrected, old]);

    const bridged = await bridgeFileToThread({
      conversationId: 'note1',
      userId: 'owner',
      file: corrected,
    });

    expect(bridged.workspacePath).toBe('data/counts-2.csv');
    expect(engine.get('counts-2.csv')).toBe('new');
    expect(engine.get('counts.csv')).toBe('old');
    expect(db.updateFile).toHaveBeenCalledWith({ file_id: 'new', filename: 'counts-2.csv' });
    expect(corrected.filename).toBe('counts-2.csv');
  });

  it('does not take a copy left in the note for a new upload of that name', async () => {
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    engine.set('counts.csv', 'from a deleted upload');
    engine.set('counts-2.csv', 'written by R');
    db.getFiles.mockResolvedValue([corrected]);

    const bridged = await bridgeFileToThread({
      conversationId: 'note1',
      userId: 'owner',
      file: corrected,
    });

    expect(bridged.workspacePath).toBe('data/counts-3.csv');
    expect(engine.get('counts-3.csv')).toBe('new');
  });

  it('lets the oldest of same-named note files keep the name', async () => {
    const old = upload('old', 'counts.csv', '2026-12-01');
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    engine.set('counts.csv', 'old');
    db.getFiles.mockResolvedValue([corrected, old]);

    const bridged = await bridgeConversationFiles('note1', 'owner');

    expect(bridged.map((f) => f.workspacePath)).toEqual(['data/counts.csv', 'data/counts-2.csv']);
    expect(engine.get('counts.csv')).toBe('old');
    expect(engine.get('counts-2.csv')).toBe('new');
    expect(db.updateFile).toHaveBeenCalledWith({ file_id: 'new', filename: 'counts-2.csv' });
  });
});
