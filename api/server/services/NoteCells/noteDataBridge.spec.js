const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('./engineClient', () => ({
  noteDataFileOwner: jest.fn(),
  uploadNoteDataFile: jest.fn(),
}));
jest.mock('~/models', () => ({
  getMessages: jest.fn(),
  getFiles: jest.fn(),
  updateFile: jest.fn(),
}));

const db = require('~/models');
const { noteDataFileOwner, uploadNoteDataFile } = require('./engineClient');
const { bridgeFileToThread, bridgeConversationFiles } = require('./noteDataBridge');

describe('noteDataBridge', () => {
  let dir;
  /** The note's data/ folder on the engine: name -> its bytes and the upload that stored them. */
  let engine;

  function upload(file_id, filename, createdAt) {
    const filePath = path.join(dir, `${file_id}__${filename}`);
    fs.writeFileSync(filePath, file_id);
    return { file_id, filename, path: filePath, bytes: 10, createdAt: new Date(createdAt) };
  }

  /** A copy in data/; `owner` null for one the engine has no record of. */
  function inNote(name, text, owner = null) {
    engine.set(name, { text, owner });
  }

  const text = (name) => engine.get(name)?.text;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-bridge-'));
    engine = new Map();
    // As the engine: a name belongs to the upload that stored it; an unrecorded copy goes to
    // the upload with the same bytes.
    noteDataFileOwner.mockImplementation(async (_note, name, fileId) => {
      const copy = engine.get(name);
      if (!copy) return 'free';
      if (copy.owner == null) return 'none';
      return copy.owner === fileId ? 'self' : 'other';
    });
    uploadNoteDataFile.mockImplementation(async (_note, name, source, fileId) => {
      const bytes = fs.readFileSync(source, 'utf8');
      const copy = engine.get(name);
      if (!copy) {
        engine.set(name, { text: bytes, owner: fileId });
      } else if (copy.owner === fileId || (copy.owner == null && copy.text === bytes)) {
        copy.owner = fileId;
      } else {
        return null;
      }
      return { bytes: 10 };
    });
    db.getMessages.mockResolvedValue([]);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the working copy of a file the note already has', async () => {
    const counts = upload('old', 'counts.csv', '2026-12-01');
    inNote('counts.csv', 'edited by the analysis', 'old');
    db.getFiles.mockResolvedValue([counts]);

    const [bridged] = await bridgeConversationFiles('note1', 'owner');

    expect(bridged.workspacePath).toBe('data/counts.csv');
    expect(text('counts.csv')).toBe('edited by the analysis');
    expect(uploadNoteDataFile).not.toHaveBeenCalled();
    expect(db.updateFile).not.toHaveBeenCalled();
  });

  it('gives a new upload sharing a name with a note file a name of its own', async () => {
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    inNote('counts.csv', 'old', 'old');

    const bridged = await bridgeFileToThread({
      conversationId: 'note1',
      userId: 'owner',
      file: corrected,
    });

    expect(bridged.workspacePath).toBe('data/counts-2.csv');
    expect(text('counts-2.csv')).toBe('new');
    expect(text('counts.csv')).toBe('old');
    expect(db.updateFile).toHaveBeenCalledWith({ file_id: 'new', filename: 'counts-2.csv' });
    expect(corrected.filename).toBe('counts-2.csv');
  });

  it('uploads a file as the user who uploaded it', async () => {
    const counts = upload('f1', 'counts.csv', '2026-12-02');
    db.getFiles.mockResolvedValue([counts]);

    await bridgeConversationFiles('note1', 'owner');

    expect(uploadNoteDataFile).toHaveBeenCalledWith(
      'note1',
      'counts.csv',
      counts.path,
      'f1',
      'owner',
    );
  });

  it('does not take a copy left in the note for a new upload of that name', async () => {
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    inNote('counts.csv', 'from a deleted upload');
    inNote('counts-2.csv', 'written by R');

    const bridged = await bridgeFileToThread({
      conversationId: 'note1',
      userId: 'owner',
      file: corrected,
    });

    expect(bridged.workspacePath).toBe('data/counts-3.csv');
    expect(text('counts-3.csv')).toBe('new');
    expect(text('counts.csv')).toBe('from a deleted upload');
  });

  it('does not take such a copy for a file first copied in when a cell runs', async () => {
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    inNote('counts.csv', 'from a deleted upload');
    db.getFiles.mockResolvedValue([corrected]);

    const [bridged] = await bridgeConversationFiles('note1', 'owner');

    expect(bridged.workspacePath).toBe('data/counts-2.csv');
    expect(text('counts-2.csv')).toBe('new');
  });

  it('gives two uploads of one name arriving at once a name each', async () => {
    const first = upload('first', 'counts.csv', '2026-12-02');
    const second = upload('second', 'counts.csv', '2026-12-02');

    const bridged = await Promise.all(
      [first, second].map((file) =>
        bridgeFileToThread({ conversationId: 'note1', userId: 'owner', file }),
      ),
    );

    expect(bridged.map((f) => f.workspacePath).sort()).toEqual([
      'data/counts-2.csv',
      'data/counts.csv',
    ]);
    for (const f of bridged) {
      expect(text(f.filename)).toBe(f.filename === first.filename ? 'first' : 'second');
    }
  });

  it('lets the upload whose bytes a note copy holds keep its name', async () => {
    const old = upload('old', 'counts.csv', '2026-12-01');
    const corrected = upload('new', 'counts.csv', '2026-12-02');
    inNote('counts.csv', 'old');
    db.getFiles.mockResolvedValue([corrected, old]);

    const bridged = await bridgeConversationFiles('note1', 'owner');

    expect(bridged.map((f) => f.workspacePath)).toEqual(['data/counts.csv', 'data/counts-2.csv']);
    expect(engine.get('counts.csv')).toEqual({ text: 'old', owner: 'old' });
    expect(text('counts-2.csv')).toBe('new');
    expect(db.updateFile).toHaveBeenCalledWith({ file_id: 'new', filename: 'counts-2.csv' });
  });
});
