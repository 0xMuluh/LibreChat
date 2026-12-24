const express = require('express');
const request = require('supertest');
const { NoteError } = require('@librechat/api');

const mockViewer = { current: null };
const mockNoteCells = {
  assertConversationAccess: jest.fn(),
  getCell: jest.fn(),
  getCellByBlockKey: jest.fn(),
  findOrCreateCell: jest.fn(),
  getShareScope: jest.fn(),
  listCells: jest.fn(),
  appendRevision: jest.fn(),
  executeCell: jest.fn(),
  getArtifactContent: jest.fn(),
};

jest.mock('~/server/middleware/optionalJwtAuth', () => (req, _res, next) => {
  if (mockViewer.current) {
    req.user = mockViewer.current;
  }
  next();
});
jest.mock('~/server/middleware/canAccessSharedNote', () => (_req, _res, next) => next());
jest.mock('~/server/services/NoteCells/service', () => mockNoteCells);
const mockCheckCitations = jest.fn();
jest.mock('~/server/services/NoteCells/engineClient', () => ({
  checkCitations: (...args) => mockCheckCitations(...args),
}));
const mockGetMessages = jest.fn();
jest.mock('~/models', () => ({ getMessages: (...args) => mockGetMessages(...args) }));

const storedCell = () => ({
  id: 'c1',
  conversationId: 'convo-private',
  blockKey: 'tool-call_1',
  revision: { id: 'r2', cellId: 'c1', revision: 2, language: 'r', content: 'edited()' },
  latestExecution: { id: 'e2', cellId: 'c1', status: 'completed', artifacts: [{ id: 'a1' }] },
});

describe('note routes: cells read through a share', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use('/api/notes', require('../notes'));
  });

  beforeEach(() => {
    mockViewer.current = null;
    mockNoteCells.getCell.mockResolvedValue(storedCell());
    mockNoteCells.getCellByBlockKey.mockResolvedValue(storedCell());
    mockNoteCells.listCells.mockResolvedValue([storedCell()]);
    mockNoteCells.getShareScope.mockResolvedValue({ cellIds: new Set(['c1']), includeFiles: true });
  });

  const sharedAccess = () =>
    mockNoteCells.assertConversationAccess.mockResolvedValue({
      conversationId: 'convo-private',
      userId: 'owner',
      isShared: true,
    });

  it('returns the latest revision and run without the note conversation id', async () => {
    sharedAccess();

    const res = await request(app).get('/api/notes/share1/cells/c1').expect(200);

    expect(mockNoteCells.assertConversationAccess).toHaveBeenCalledWith('share1', '', {
      readOnly: true,
    });
    expect(mockNoteCells.getCell).toHaveBeenCalledWith('convo-private', 'owner', 'c1');
    expect(res.body.conversationId).toBeUndefined();
    expect(res.body.revision.content).toBe('edited()');
    expect(res.body.latestExecution.id).toBe('e2');
    expect(res.body.latestExecution.artifacts[0].contentUrl).toBe(
      '/api/notes/share1/cells/c1/executions/e2/artifacts/a1/content',
    );
  });

  it('leaves the conversation id out of listed and blockKey cells too', async () => {
    sharedAccess();

    const list = await request(app).get('/api/notes/share1/cells').expect(200);
    const byKey = await request(app)
      .get('/api/notes/share1/cells')
      .query({ blockKey: 'tool-call_1' })
      .expect(200);

    expect(list.body.cells).toHaveLength(1);
    expect(list.body.cells[0].conversationId).toBeUndefined();
    expect(byKey.body.conversationId).toBeUndefined();
    expect(byKey.body.id).toBe('c1');
  });

  it("keeps the conversation id for the owner's own note", async () => {
    mockViewer.current = { id: 'owner' };
    mockNoteCells.assertConversationAccess.mockResolvedValue({
      conversationId: 'convo-private',
      userId: 'owner',
    });

    const res = await request(app).get('/api/notes/convo-private/cells/c1').expect(200);

    expect(res.body.conversationId).toBe('convo-private');
  });
});

describe('note routes: creating a cell', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/notes', require('../notes'));
  });

  beforeEach(() => {
    mockViewer.current = { id: 'owner' };
    mockNoteCells.assertConversationAccess.mockResolvedValue({
      conversationId: 'convo-b',
      userId: 'owner',
    });
  });

  const post = () =>
    request(app)
      .post('/api/notes/convo-b/cells')
      .send({ messageId: 'msg-of-a', blockKey: 'tool-call_1', content: 'x' });

  it("sends the code with a refusal for another note's message", async () => {
    mockNoteCells.findOrCreateCell.mockRejectedValue(
      new NoteError('The message belongs to another note', 409, 'message_in_other_note'),
    );

    const res = await post().expect(409);

    expect(res.body).toEqual({
      error: 'The message belongs to another note',
      code: 'message_in_other_note',
    });
    expect(mockNoteCells.findOrCreateCell).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'convo-b', messageId: 'msg-of-a' }),
      expect.any(Function),
    );
  });

  it('sends no code from other errors', async () => {
    mockNoteCells.findOrCreateCell.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    );

    const res = await post().expect(500);

    expect(res.body.code).toBeUndefined();
  });

  it('creates the cell in the language the page names', async () => {
    mockNoteCells.findOrCreateCell.mockResolvedValue({ id: 'c1' });

    await request(app)
      .post('/api/notes/convo-b/cells')
      .send({ content: 'x = 1', language: 'python' })
      .expect(201);

    expect(mockNoteCells.findOrCreateCell).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: 'x = 1', language: 'python' }),
      expect.any(Function),
    );
  });

  it("leaves a revision's language to the cell when the page names none", async () => {
    mockNoteCells.appendRevision.mockResolvedValue({ id: 'r3' });

    await request(app)
      .post('/api/notes/convo-b/cells/c1/revisions')
      .send({ content: 'x = 2' })
      .expect(201);

    expect(mockNoteCells.appendRevision).toHaveBeenCalledWith({
      conversationId: 'convo-b',
      userId: 'owner',
      cellId: 'c1',
      content: 'x = 2',
      language: undefined,
    });
  });
});

describe('note routes: an add-on write guard', () => {
  const { loadAddons } = require('@librechat/api');
  const guard = jest.fn();
  let app;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    process.env.OMICSBASE_ADDONS = 'signoff';
    await loadAddons({
      app,
      getAppConfig: jest.fn(),
      models: {},
      recordAuditEntry: jest.fn(),
      requireJwtAuth: (_req, _res, next) => next(),
      load: () => ({ register: (ctx) => ctx.guards.beforeConversationWrite(guard) }),
    });
    delete process.env.OMICSBASE_ADDONS;
    app.use('/api/notes', require('../notes'));
  });

  beforeEach(() => {
    mockViewer.current = { id: 'owner' };
    mockNoteCells.assertConversationAccess.mockResolvedValue({
      conversationId: 'convo-b',
      userId: 'owner',
    });
    mockNoteCells.appendRevision.mockResolvedValue({ id: 'r3' });
    mockNoteCells.executeCell.mockResolvedValue({ id: 'e3' });
    guard.mockReset();
    guard.mockReturnValue({ allowed: true });
  });

  it('asks the guard and saves an allowed revision', async () => {
    await request(app)
      .post('/api/notes/convo-b/cells/c1/revisions')
      .send({ content: 'x' })
      .expect(201);

    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner', conversationId: 'convo-b', kind: 'note.revise' }),
    );
    expect(mockNoteCells.appendRevision).toHaveBeenCalled();
  });

  it('answers 423 with the reason when the guard refuses, and saves nothing', async () => {
    guard.mockReturnValue({ allowed: false, reason: 'The note is signed off' });

    const res = await request(app)
      .post('/api/notes/convo-b/cells/c1/revisions')
      .send({ content: 'x' })
      .expect(423);

    expect(res.body).toEqual({ error: 'The note is signed off' });
    expect(mockNoteCells.appendRevision).not.toHaveBeenCalled();
  });

  it('refuses a new cell in a note the guard refuses', async () => {
    guard.mockReturnValue({ allowed: false, reason: 'The note is signed off' });
    const created = jest.fn();
    mockNoteCells.findOrCreateCell.mockImplementationOnce(async (_input, canCreate) =>
      (await canCreate()) ? created() : null,
    );

    const res = await request(app).post('/api/notes/convo-b/cells').send({ content: 'x' });

    expect(res.status).toBe(423);
    expect(res.body).toEqual({ error: 'The note is signed off' });
    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'convo-b', kind: 'note.revise' }),
    );
    expect(created).not.toHaveBeenCalled();
  });

  it("still returns a refused note's existing cell without asking the guard", async () => {
    guard.mockReturnValue({ allowed: false, reason: 'The note is signed off' });
    mockNoteCells.findOrCreateCell.mockResolvedValueOnce(storedCell());

    const res = await request(app)
      .post('/api/notes/convo-b/cells')
      .send({ messageId: 'm1', blockKey: 'tool-call_1' })
      .expect(201);

    expect(res.body.id).toBe('c1');
    expect(guard).not.toHaveBeenCalled();
  });

  it('refuses a run when the guard throws', async () => {
    guard.mockRejectedValue(new Error('review store down'));

    await request(app).post('/api/notes/convo-b/cells/c1/execute').expect(423);

    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ kind: 'note.execute' }));
    expect(mockNoteCells.executeCell).not.toHaveBeenCalled();
  });
});

describe('note routes: serving an artifact', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use('/api/notes', require('../notes'));
  });

  beforeEach(() => {
    mockViewer.current = { id: 'owner' };
    mockNoteCells.assertConversationAccess.mockResolvedValue({
      conversationId: 'convo-b',
      userId: 'owner',
    });
  });

  const get = (artifact, buffer) => {
    mockNoteCells.getArtifactContent.mockResolvedValue({
      buffer: Buffer.from(buffer),
      contentType: artifact.mimeType,
      artifact,
    });
    return request(app).get('/api/notes/convo-b/cells/c1/executions/e1/artifacts/a1/content');
  };

  it('keeps an interactive output off this origin: it is saved, sandboxed and reaches nothing', async () => {
    const res = await get(
      {
        artifactType: 'widget',
        relativePath: 'runs/r1/widgets/widget_001.html',
        mimeType: 'text/html',
      },
      '<html><script>fetch("/api/user")</script></html>',
    ).expect(200);

    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['content-security-policy']).toMatch(/^sandbox;/);
    expect(res.headers['content-security-policy']).toContain("connect-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sandboxes any page a cell saved, whatever kind of output it is', async () => {
    for (const mimeType of ['text/html; charset=utf-8', 'image/svg+xml']) {
      const res = await get(
        { artifactType: 'file', relativePath: 'figures/volcano.html', mimeType },
        '<script>1</script>',
      ).expect(200);
      expect(res.headers['content-disposition']).toMatch(/^attachment;/);
      expect(res.headers['content-security-policy']).toMatch(/^sandbox;/);
    }
  });

  it('leaves a plot shown in the page as it was', async () => {
    const res = await get(
      { artifactType: 'plot', relativePath: 'runs/r1/plots/1.png', mimeType: 'image/png' },
      'PNG',
    ).expect(200);

    expect(res.headers['content-disposition']).toMatch(/^inline;/);
    expect(res.headers['content-security-policy']).toBeUndefined();
  });
});

describe('note routes: papers a reply cites', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use('/api/notes', require('../notes'));
  });

  it('counts the searches its messages show, as a copied note can lack the search log', async () => {
    mockViewer.current = { id: 'owner' };
    mockNoteCells.assertConversationAccess.mockResolvedValue({
      conversationId: 'copy',
      userId: 'owner',
    });
    const paper = (output, name = 'search_literature_mcp_notethreads') => ({
      content: [
        { type: 'text', text: 'Next.' },
        { type: 'tool_call', tool_call: { name, output } },
      ],
    });
    mockGetMessages.mockImplementation(async (filter) =>
      filter.messageId
        ? [{ text: 'As in 10.1000/Shown, PMID 12345678, 10.1000/ran and PMID 1234567.' }]
        : [
            paper('   Roe. Gut, 2024. DOI: 10.1000/Shown | PMID: 12345678 | https://example.org'),
            paper('DOI: 10.1000/ran | https://example.org', 'execute_r_cell_mcp_notethreads'),
            paper('No papers found in Europe PMC for "Roe 10.1000/asked gut".'),
          ],
    );
    mockCheckCitations.mockResolvedValue({
      matched: [],
      unmatched: [
        { kind: 'doi', value: '10.1000/shown' },
        { kind: 'pmid', value: '12345678' },
        { kind: 'doi', value: '10.1000/ran' },
        { kind: 'doi', value: '10.1000/asked' },
        { kind: 'pmid', value: '1234567' },
      ],
    });

    const res = await request(app).get('/api/notes/copy/messages/m1/citations').expect(200);

    expect(res.body).toEqual({
      matched: [],
      unmatched: [
        { kind: 'doi', value: '10.1000/ran' },
        { kind: 'doi', value: '10.1000/asked' },
        { kind: 'pmid', value: '1234567' },
      ],
    });
  });
});
