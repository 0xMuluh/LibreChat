import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { NoteEngineResult, NoteEngineStatus } from './contracts';
import type { NoteDependencies } from './serviceTypes';
import { bindNoteThread, isAgentCellTool, isAgentCellReadTool, setNotesConfig } from './mcp';
import models from '../../../../api/server/services/NoteCells/models';
import { createNoteService } from './service';

let mongo: MongoMemoryServer;
const bridge = jest.fn(async () => {});
const finished = (result: NoteEngineResult): NoteEngineStatus => ({
  phase: 'done',
  done: true,
  result,
});
const start = jest.fn(async () => ({ phase: 'starting_r' as const }));
const status = jest.fn(
  async (): Promise<NoteEngineStatus | null> => finished({ success: true, stdout: '42' }),
);
const cancel = jest.fn(async () => {});
const artifact = jest.fn(async () => ({ buffer: Buffer.from('plot'), contentType: 'image/png' }));
const service = createNoteService({
  models,
  getConversationModel: () => undefined,
  bridgeConversationFiles: bridge,
  startExecution: start,
  getExecutionStatus: status,
  pollSleep: () => new Promise((resolve) => setImmediate(resolve)),
  fetchArtifactFromEngine: artifact,
  signalCancel: cancel,
});

/** A run left behind by a server that stopped: on record, followed by no job. */
async function orphanExecution(fields: Record<string, unknown> = {}) {
  const cell = await service.createCell({ conversationId: 'chat', userId: 'alice', content: '1' });
  const execution = await models.NoteCellExecution.create({
    cellId: cell.id,
    revisionId: cell.latestRevisionId,
    conversationId: 'chat',
    user: 'alice',
    status: 'running',
    createdAt: new Date(Date.now() - 60000),
    ...fields,
  });
  return { cellId: cell.id, executionId: String(execution._id) };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
afterEach(async () => {
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
  jest.clearAllMocks();
  setNotesConfig(undefined);
  status.mockImplementation(async () => finished({ success: true, stdout: '42' }));
});

test('preserves cell identity, revisions, durable results and console artifact access', async () => {
  const cell = (await service.findOrCreateCell({
    conversationId: 'chat',
    userId: 'alice',
    messageId: 'msg',
    blockKey: 'block',
    content: 'print(42)',
  }))!;
  const same = await service.findOrCreateCell({
    conversationId: 'chat',
    userId: 'alice',
    messageId: 'msg',
    blockKey: 'block',
    content: 'ignored',
  });
  expect(same?.id).toBe(cell.id);
  const revision = await service.appendRevision({
    conversationId: 'chat',
    userId: 'alice',
    cellId: cell.id,
    content: '42',
  });
  expect(revision.revision).toBe(2);
  const execution = await service.executeCell({
    conversationId: 'chat',
    userId: 'alice',
    cellId: cell.id,
  });
  await service.waitForExecution(execution.id);
  const result = await service.getExecution('chat', 'alice', cell.id, execution.id);
  expect(result.status).toBe('completed');
  expect(result.stdout).toBe('42');
  expect(bridge).toHaveBeenCalledWith('chat', 'alice');
  const output = await service.getArtifactContent(
    'chat',
    'alice',
    cell.id,
    execution.id,
    result.artifacts[0].id,
  );
  expect('buffer' in output ? output.buffer.toString() : null).toBe('42');
  expect(artifact).not.toHaveBeenCalled();
  await expect(service.getExecution('chat', 'bob', cell.id, execution.id)).rejects.toMatchObject({
    status: 404,
  });
});

test('an earlier run gives the code it ran after the cell got newer code', async () => {
  const owner = { conversationId: 'chat', userId: 'alice' };
  const cell = await service.createCell({ ...owner, content: 'x <- 1' });
  const first = await service.executeCell({ ...owner, cellId: cell.id });
  await service.waitForExecution(first.id);
  await service.appendRevision({ ...owner, cellId: cell.id, content: 'x <- 2' });
  const second = await service.executeCell({ ...owner, cellId: cell.id });
  await service.waitForExecution(second.id);
  expect((await service.getExecution('chat', 'alice', cell.id, first.id)).code).toBe('x <- 1');
  expect((await service.getExecution('chat', 'alice', cell.id, second.id)).code).toBe('x <- 2');
});

test('a cell keeps its language through revisions and runs in it', async () => {
  setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
  const owner = { conversationId: 'chat', userId: 'alice' };
  expect((await service.createCell({ ...owner, content: '1' })).revision?.language).toBe('r');
  const cell = (await service.findOrCreateCell({
    ...owner,
    content: 'x = 1',
    language: 'python',
  }))!;
  expect(cell.revision?.language).toBe('python');
  const kept = await service.appendRevision({ ...owner, cellId: cell.id, content: 'x = 2' });
  expect(kept.language).toBe('python');
  const execution = await service.executeCell({ ...owner, cellId: cell.id });
  await service.waitForExecution(execution.id);
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ code: 'x = 2', language: 'python', userId: 'alice' }),
  );
  const changed = await service.appendRevision({
    ...owner,
    cellId: cell.id,
    content: 'x <- 3',
    language: 'r',
  });
  expect(changed.language).toBe('r');
});

test('a language outside notes.languages is refused with 400 before anything is saved', async () => {
  setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
  const owner = { conversationId: 'chat', userId: 'alice' };
  await expect(service.createCell({ ...owner, content: 'x', language: 'julia' })).rejects.toEqual(
    expect.objectContaining({
      status: 400,
      message: 'Unknown cell language: julia. Notes run r, python.',
    }),
  );
  expect(await models.NoteCell.countDocuments({})).toBe(0);
  const cell = await service.createCell({ ...owner, content: 'x = 1', language: 'python' });
  await expect(
    service.appendRevision({ ...owner, cellId: cell.id, content: 'x', language: 'julia' }),
  ).rejects.toEqual(expect.objectContaining({ status: 400 }));
  expect(await models.NoteCellRevision.countDocuments({ cellId: cell.id })).toBe(1);
});

test('with only R configured a cell stays R whatever language the page names', async () => {
  const owner = { conversationId: 'chat', userId: 'alice' };
  const cell = await service.createCell({ ...owner, content: 'x = 1', language: 'python' });
  expect(cell.revision?.language).toBe('r');
  const revision = await service.appendRevision({
    ...owner,
    cellId: cell.id,
    content: 'x <- 2',
    language: 'julia',
  });
  expect(revision.language).toBe('r');
});

test('a download refuses a file a later cell replaced and serves one it did not', async () => {
  const { Readable } = await import('stream');
  const saved = new Date('2026-12-09T08:00:00.400Z');
  const served = { contentLength: '12', lastModified: 'Wed, 09 Dec 2026 08:00:00 GMT' };
  const stream = jest.fn(async () => ({
    stream: Readable.from(['a,b\n1,2\n3,4\n']),
    contentType: 'text/csv',
    ...served,
  }));
  const files = createNoteService({
    models,
    getConversationModel: () => undefined,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    streamArtifactFromEngine: stream,
    signalCancel: cancel,
  });
  const cell = await files.createCell({ conversationId: 'chat', userId: 'alice', content: '1' });
  const execution = await models.NoteCellExecution.create({
    cellId: cell.id,
    revisionId: cell.latestRevisionId,
    conversationId: 'chat',
    user: 'alice',
    status: 'completed',
  });
  const file = await models.NoteExecutionArtifact.create({
    executionId: execution._id,
    conversationId: 'chat',
    user: 'alice',
    artifactType: 'file',
    relativePath: 'results/summary.csv',
    mimeType: 'text/csv',
    byteSize: 12,
    modifiedAt: saved,
  });
  const download = () =>
    files.getArtifactContent('chat', 'alice', cell.id, String(execution._id), String(file._id));

  await expect(download()).resolves.toHaveProperty('stream');
  served.lastModified = 'Wed, 09 Dec 2026 08:03:10 GMT'; // rewritten by a later cell
  await expect(download()).rejects.toMatchObject({ status: 410 });
  served.lastModified = 'Wed, 09 Dec 2026 08:00:00 GMT';
  served.contentLength = '30'; // rewritten within the same second
  await expect(download()).rejects.toMatchObject({ status: 410 });
});

test('an interactive page is streamed, never larger than the engine keeps, and only as the run saved it', async () => {
  const { Readable } = await import('stream');
  const served: { contentLength: string | null; body: () => InstanceType<typeof Readable> } = {
    contentLength: '9',
    body: () => Readable.from([Buffer.from('<p>fig</>')]),
  };
  const stream = jest.fn(async () => ({
    stream: served.body(),
    contentType: 'text/html',
    contentLength: served.contentLength,
  }));
  const pages = createNoteService({
    models,
    getConversationModel: () => undefined,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    streamArtifactFromEngine: stream,
    signalCancel: cancel,
  });
  const cell = await pages.createCell({ conversationId: 'chat', userId: 'alice', content: '1' });
  const execution = await models.NoteCellExecution.create({
    cellId: cell.id,
    revisionId: cell.latestRevisionId,
    conversationId: 'chat',
    user: 'alice',
    status: 'completed',
  });
  const widget = await models.NoteExecutionArtifact.create({
    executionId: execution._id,
    conversationId: 'chat',
    user: 'alice',
    artifactType: 'widget',
    relativePath: 'runs/cell_1/widgets/widget_001.html',
    mimeType: 'text/html',
    byteSize: 9,
  });
  const read = () =>
    pages.getArtifactContent('chat', 'alice', cell.id, String(execution._id), String(widget._id));
  const drain = async (source: InstanceType<typeof Readable>) => {
    let bytes = 0;
    for await (const chunk of source) {
      bytes += (chunk as Buffer).length;
    }
    return bytes;
  };

  const content = await read();
  expect('stream' in content && (await drain(content.stream))).toBe(9);
  expect(stream).toHaveBeenCalledWith('chat', 'runs/cell_1/widgets/widget_001.html');

  served.contentLength = '3000000000'; // a later cell wrote a huge page at the same path
  await expect(read()).rejects.toMatchObject({ status: 410 });

  await models.NoteExecutionArtifact.updateOne({ _id: widget._id }, { byteSize: 0 });
  await expect(read()).rejects.toMatchObject({ status: 413 });

  // A length the engine does not state: the stream itself ends past the cap.
  served.contentLength = null;
  served.body = () =>
    Readable.from(
      (function* () {
        for (let i = 0; i < 30; i++) {
          yield Buffer.alloc(1_000_000);
        }
      })(),
    );
  const unsized = await read();
  await expect('stream' in unsized ? drain(unsized.stream) : 0).rejects.toMatchObject({
    status: 413,
  });
});

test('an add-on reads a file by its path in the note, and never one outside it', async () => {
  const { Readable } = await import('stream');
  const body = Readable.from(['a,b\n']);
  const stream = jest.fn(async () => ({
    stream: body,
    contentType: 'text/csv',
    contentLength: '4' as string | null,
  }));
  const files = createNoteService({
    models,
    getConversationModel: () => undefined,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    streamArtifactFromEngine: stream,
    signalCancel: cancel,
  });

  await expect(
    files.readArtifact({ conversationId: 'chat', path: 'results/summary.csv' }),
  ).resolves.toEqual({ stream: body, contentType: 'text/csv', bytes: 4 });
  expect(stream).toHaveBeenCalledWith('chat', 'results/summary.csv');
  stream.mockResolvedValueOnce({ stream: body, contentType: 'text/csv', contentLength: null });
  await expect(files.readArtifact({ conversationId: 'chat', path: 'a.csv' })).resolves.toEqual(
    expect.objectContaining({ bytes: null }),
  );
  for (const path of ['../other/secret.csv', 'runs/../../other/x', '/etc/passwd']) {
    await expect(files.readArtifact({ conversationId: 'chat', path })).rejects.toMatchObject({
      status: 400,
    });
  }
  for (const conversationId of ['', '.', '..', 'chat/../other-chat']) {
    await expect(
      files.readArtifact({ conversationId, path: 'other-chat/results/x.csv' }),
    ).rejects.toMatchObject({ status: 400 });
  }
  expect(stream).toHaveBeenCalledTimes(2);
});

test('cancellation remains authoritative when engine success arrives afterward', async () => {
  let release: (status: NoteEngineStatus) => void = () => {
    throw new Error('Engine not started');
  };
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  status.mockImplementation(
    () =>
      new Promise<NoteEngineStatus>((resolve) => {
        release = resolve;
        entered();
      }),
  );
  const cell = await service.createCell({
    conversationId: 'chat',
    userId: 'alice',
    content: 'Sys.sleep(10)',
  });
  const execution = await service.executeCell({
    conversationId: 'chat',
    userId: 'alice',
    cellId: cell.id,
  });
  await started;
  await service.cancelExecution('chat', 'alice', cell.id, execution.id);
  expect(cancel).toHaveBeenCalledWith('chat', execution.id);
  release(finished({ success: true, stdout: 'late result' }));
  await service.waitForExecution(execution.id);
  expect((await service.getExecution('chat', 'alice', cell.id, execution.id)).status).toBe(
    'cancelled',
  );
});

test('a cell run by the user gets 600 seconds and reports phase, book references and server time', async () => {
  status.mockImplementation(async () =>
    finished({ success: true, stdout: '42', book_refs: { sections: [{ book: 'OMA' }] } }),
  );
  const cell = await service.createCell({ conversationId: 'chat', userId: 'alice', content: '42' });
  const execution = await service.executeCell({
    conversationId: 'chat',
    userId: 'alice',
    cellId: cell.id,
  });
  expect(execution.timeoutSeconds).toBe(600);
  expect(execution.phase).toBeNull();
  expect(execution.serverNow).toBeInstanceOf(Date);
  await service.waitForExecution(execution.id);
  expect(start).toHaveBeenCalledWith({
    code: '42',
    language: 'r',
    threadId: 'chat',
    executionId: execution.id,
    timeoutSeconds: 600,
    userId: 'alice',
  });
  const result = await service.getExecution('chat', 'alice', cell.id, execution.id);
  expect(result.status).toBe('completed');
  expect(result.phase).toBe('done');
  expect(result.phaseStartedAt).toBeInstanceOf(Date);
  expect(result.rStartedAt).toBeNull();
  expect(result.bookRefs).toEqual({ sections: [{ book: 'OMA' }] });
  const events = await service.listEvents('chat', 'alice', cell.id, execution.id);
  expect(
    events.map((event) => (event.eventType === 'phase' ? event.payload?.phase : event.eventType)),
  ).toEqual(['queued', 'running', 'preparing_files', 'starting_r', 'done', 'completed']);
});

test('an agent cell is found by its tool-call key with its latest execution', async () => {
  const ownedByAlice = {
    findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'c1', user: 'alice' }) }) }),
  } as unknown as ReturnType<NoteDependencies['getConversationModel']>;
  const agentService = createNoteService({
    models,
    getConversationModel: () => ownedByAlice,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });
  const text = await agentService.runAgentCell({
    conversationId: 'chat',
    code: 'print(42)',
    choices: 'Prints the answer.',
    toolCallId: 'call_1',
  });
  expect(text).toContain('status=completed');
  const cell = await agentService.getCellByBlockKey('chat', 'alice', 'tool-call_1');
  expect(cell.blockKey).toBe('tool-call_1');
  expect(cell.revision?.content).toBe('print(42)');
  expect(cell.revision?.choices).toBe('Prints the answer.');
  expect(cell.latestExecution?.choices).toBe('Prints the answer.');
  expect(cell.latestExecution?.status).toBe('completed');
  expect(cell.latestExecution?.phase).toBe('done');
  expect(cell.latestExecution?.artifacts).toHaveLength(1);
  await expect(agentService.getCellByBlockKey('chat', 'bob', 'tool-call_1')).rejects.toMatchObject({
    status: 404,
  });
  await expect(agentService.getCellByBlockKey('chat', 'alice', 'tool-other')).rejects.toMatchObject(
    { status: 404 },
  );

  const rerun = await agentService.executeCell({
    conversationId: 'chat',
    userId: 'alice',
    cellId: cell.id,
  });
  expect(rerun.choices).toBe('Prints the answer.');
  await agentService.waitForExecution(rerun.id);
});

test('the restart sweep closes runs the engine no longer knows as interrupted', async () => {
  status.mockResolvedValue(null);
  const { cellId, executionId } = await orphanExecution({ status: 'queued' });
  expect(await service.sweepExecutions()).toBe(1);
  await service.waitForExecution(executionId);
  const result = await service.getExecution('chat', 'alice', cellId, executionId);
  expect(result.status).toBe('failed');
  expect(result.phase).toBe('interrupted');
  expect(result.error).toBe('Interrupted by a server restart. Run the cell again.');
  expect(start).not.toHaveBeenCalled();
  // Idempotent: nothing is left to sweep and the record is not touched again.
  expect(await service.sweepExecutions()).toBe(0);
});

test('the restart sweep saves the result of a run that finished meanwhile', async () => {
  status.mockResolvedValue(finished({ success: true, stdout: 'done while away' }));
  const { cellId, executionId } = await orphanExecution();
  await service.sweepExecutions();
  await service.waitForExecution(executionId);
  const result = await service.getExecution('chat', 'alice', cellId, executionId);
  expect(result.status).toBe('completed');
  expect(result.stdout).toBe('done while away');
  expect(result.artifacts).toHaveLength(1);
});

test('the restart sweep keeps following a run that is still running', async () => {
  let running = true;
  status.mockImplementation(async () =>
    running
      ? { phase: 'running', output: 'tick', next_offset: 4 }
      : finished({ success: true, stdout: 'tick tock' }),
  );
  const { cellId, executionId } = await orphanExecution({ phase: 'running' });
  await service.sweepExecutions();
  while (status.mock.calls.length < 2) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect((await service.getExecution('chat', 'alice', cellId, executionId)).status).toBe('running');
  running = false;
  await service.waitForExecution(executionId);
  const result = await service.getExecution('chat', 'alice', cellId, executionId);
  expect(result.status).toBe('completed');
  expect(result.stdout).toBe('tick tock');
});

test('asking for an orphaned run reconciles it without the sweep', async () => {
  status.mockResolvedValue(null);
  const { cellId, executionId } = await orphanExecution();
  expect((await service.getExecution('chat', 'alice', cellId, executionId)).status).toBe('running');
  await service.waitForExecution(executionId);
  const result = await service.getExecution('chat', 'alice', cellId, executionId);
  expect(result.status).toBe('failed');
  expect(result.phase).toBe('interrupted');
  expect(status).toHaveBeenCalledTimes(1);
});

test('a run just created is not taken for an orphan', async () => {
  const { cellId, executionId } = await orphanExecution({ createdAt: new Date() });
  await service.getExecution('chat', 'alice', cellId, executionId);
  expect(service.waitForExecution(executionId)).toBeUndefined();
  expect(status).not.toHaveBeenCalled();
});

test('the note execution, book and literature search tools receive the host conversation binding', () => {
  const input = { code: '42', thread_id: 'model-selected' };
  expect(bindNoteThread('notethreads', 'execute_r_cell', input, 'host-chat')).toEqual({
    code: '42',
    thread_id: 'host-chat',
  });
  expect(
    bindNoteThread('notethreads', 'search_bioc_books', { query: 'alpha' }, 'host-chat'),
  ).toEqual({ query: 'alpha', thread_id: 'host-chat' });
  expect(
    bindNoteThread('notethreads', 'search_literature', { query: 'Akkermansia' }, 'host-chat'),
  ).toEqual({ query: 'Akkermansia', thread_id: 'host-chat' });
  expect(bindNoteThread('another', 'search_bioc_books', input, 'host-chat')).toBe(input);
  expect(bindNoteThread('another', 'execute_r_cell', input, 'host-chat')).toBe(input);
  // Any other tool of the notes server is bound by its schema, and refused without one.
  expect(() => bindNoteThread('notethreads', 'other', input, 'host-chat')).toThrow(
    'other is refused: its input schema could not be read.',
  );
  expect(
    bindNoteThread('notethreads', 'read_cell', { cell_id: 'c1', thread_id: 'x' }, 'host-chat'),
  ).toEqual({ cell_id: 'c1', thread_id: 'host-chat' });
  expect(isAgentCellReadTool('notethreads', 'read_cell')).toBe(true);
  expect(isAgentCellReadTool('another', 'read_cell')).toBe(false);
});

test('read_cell shows a cell with its earlier code, only in its own note', async () => {
  const ownedByAlice = {
    findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'c1', user: 'alice' }) }) }),
  } as unknown as ReturnType<NoteDependencies['getConversationModel']>;
  const agentService = createNoteService({
    models,
    getConversationModel: () => ownedByAlice,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });
  status.mockImplementation(async () => finished({ success: true, markdown: 'padj < 0.05: 4' }));
  const cellIdOf = (text: string) => /\[cell_id: "([0-9a-f]{24})"\]/.exec(text)?.[1] ?? '';
  const first = cellIdOf(
    await agentService.runAgentCell({ conversationId: 'chat', code: 'x <- round(rel * 100)' }),
  );
  const second = cellIdOf(
    await agentService.runAgentCell({
      conversationId: 'chat',
      code: 'res <- DESeq(x)',
      choices: 'DESeq2 on x.',
    }),
  );

  const text = await agentService.readAgentCell({ conversationId: 'chat', cellId: second });
  expect(text).toContain(`[cell_id: "${second}"] status: completed`);
  expect(text).toContain('x <- round(rel * 100)');
  expect(text).toContain('res <- DESeq(x)');
  expect(text).toContain('DESeq2 on x.');
  expect(text).toContain('padj < 0.05: 4');
  expect(text.indexOf('x <- round')).toBeLessThan(text.indexOf('res <- DESeq'));

  const firstText = await agentService.readAgentCell({ conversationId: 'chat', cellId: first });
  expect(firstText).toContain('This is the first cell in the note.');
  expect(firstText).not.toContain('res <- DESeq(x)');

  await agentService.appendRevision({
    conversationId: 'chat',
    userId: 'alice',
    cellId: second,
    content: 'res <- DESeq(x, test = "LRT")',
  });
  const edited = await agentService.readAgentCell({ conversationId: 'chat', cellId: second });
  expect(edited).toContain('res <- DESeq(x)\n');
  expect(edited).not.toContain('test = "LRT"');
  expect(edited).toContain('DESeq2 on x.');
  expect(edited).toContain('padj < 0.05: 4');
  expect(edited).toContain('The cell was edited after this run');
  expect(text).not.toContain('The cell was edited after this run');

  const unrun = await agentService.createCell({
    conversationId: 'chat',
    userId: 'alice',
    content: 'plot(res)',
  });
  const unrunText = await agentService.readAgentCell({ conversationId: 'chat', cellId: unrun.id });
  expect(unrunText).toContain(`[cell_id: "${unrun.id}"] status: not run`);
  expect(unrunText).toContain('plot(res)');
  expect(unrunText).not.toContain('The cell was edited after this run');

  const none = 'No cell with that cell_id in this note.';
  expect(await agentService.readAgentCell({ conversationId: 'other', cellId: second })).toBe(none);
  expect(await agentService.readAgentCell({ conversationId: 'chat', cellId: 'nope' })).toBe(none);
});

test("read_cell shows each cell's code in that cell's language", async () => {
  setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
  const ownedByAlice = {
    findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'c1', user: 'alice' }) }) }),
  } as unknown as ReturnType<NoteDependencies['getConversationModel']>;
  const agentService = createNoteService({
    models,
    getConversationModel: () => ownedByAlice,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });
  const cellIdOf = (text: string) => /\[cell_id: "([0-9a-f]{24})"\]/.exec(text)?.[1] ?? '';
  await agentService.runAgentCell({ conversationId: 'chat', code: 'x <- 1' });
  const second = cellIdOf(
    await agentService.runAgentCell({ conversationId: 'chat', code: 'y = 2', language: 'python' }),
  );
  const text = await agentService.readAgentCell({ conversationId: 'chat', cellId: second });
  expect(text).toContain('```r\nx <- 1\n```');
  expect(text).toContain("This cell's code:\n```python\ny = 2\n```");
});

test('only the note execution tool is run by OmicsBase itself', () => {
  expect(isAgentCellTool('notethreads', 'execute_r_cell')).toBe(true);
  expect(isAgentCellTool('notethreads', 'r_help')).toBe(false);
  expect(isAgentCellTool('another', 'execute_r_cell')).toBe(false);
});

test('assertConversationAccess handles owner and read-only shared link resolution', async () => {
  const fakeConvoModel = {
    findOne: jest.fn(({ conversationId, user }) => ({
      select: () => ({
        lean: async () => {
          if (conversationId === 'convo1' && user === 'alice') {
            return { _id: 'c1', user: 'alice' };
          }
          return null;
        },
      }),
    })),
  } as unknown as ReturnType<NoteDependencies['getConversationModel']>;

  const fakeSharedLinkModel = {
    findOne: jest.fn((query) => ({
      select: () => ({
        lean: async () => {
          if (query.shareId === 'share123') {
            return { conversationId: 'convo1', user: 'alice', shareId: 'share123' };
          }
          return null;
        },
      }),
    })),
  } as unknown as ReturnType<NonNullable<NoteDependencies['getSharedLinkModel']>>;

  const authService = createNoteService({
    models,
    getConversationModel: () => fakeConvoModel,
    getSharedLinkModel: () => fakeSharedLinkModel,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });

  // 1. Owner can access (read or write)
  const ownerAccess = await authService.assertConversationAccess('convo1', 'alice');
  expect(ownerAccess).toEqual({ conversationId: 'convo1', userId: 'alice' });

  // 2. Non-owner without readOnly cannot access (e.g. mutation)
  await expect(
    authService.assertConversationAccess('convo1', 'bob', { readOnly: false }),
  ).rejects.toMatchObject({
    status: 404,
  });

  // 3. Non-owner with readOnly can access via active SharedLink
  const sharedAccess = await authService.assertConversationAccess('share123', 'bob', {
    readOnly: true,
  });
  expect(sharedAccess).toEqual({ conversationId: 'convo1', userId: 'alice', isShared: true });

  // 4. Unauthenticated viewer with readOnly can access via active SharedLink
  const anonAccess = await authService.assertConversationAccess('share123', undefined, {
    readOnly: true,
  });
  expect(anonAccess).toEqual({ conversationId: 'convo1', userId: 'alice', isShared: true });

  // 5. The note's own conversation id does not open its share to others
  await expect(
    authService.assertConversationAccess('convo1', 'bob', { readOnly: true }),
  ).rejects.toMatchObject({ status: 404 });

  // 6. Invalid shareId rejected
  await expect(
    authService.assertConversationAccess('badshare', undefined, { readOnly: true }),
  ).rejects.toMatchObject({
    status: 404,
  });
});

test('a user may add to their own note or to a new one under an id the app makes', async () => {
  const newId = '0b6f3c1e-7a52-4d0e-9a4b-2f1f5f0c8e11';
  const inProgress = '5f0c8e11-7a52-4d0e-9a4b-2f1f0b6f3c1e';
  const saved = {
    findOne: ({ conversationId }: { conversationId: string }) => ({
      select: () => ({
        lean: async () => (conversationId === 'old-note' ? { user: 'alice' } : null),
      }),
    }),
  } as unknown as ReturnType<NoteDependencies['getConversationModel']>;
  const notes = createNoteService({
    models,
    getConversationModel: () => saved,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });
  // A note whose first reply is still being written has cells before its conversation is saved.
  await notes.createCell({ conversationId: inProgress, userId: 'alice' });

  await notes.assertOwnOrNewNote('old-note', 'alice');
  await notes.assertOwnOrNewNote(inProgress, 'alice');
  await notes.assertOwnOrNewNote(newId, 'bob');
  for (const note of ['old-note', inProgress]) {
    await expect(notes.assertOwnOrNewNote(note, 'bob')).rejects.toMatchObject({ status: 404 });
  }
  // On a disk that takes capital and small letters as the same, the last is alice's folder.
  for (const id of ['users', inProgress.toUpperCase()]) {
    await expect(notes.assertOwnOrNewNote(id, 'bob')).rejects.toMatchObject({ status: 400 });
  }
});

test('a share scope holds only the cells its messages reference', async () => {
  const shown = await service.createCell({ conversationId: 'chat', userId: 'alice' });
  const byToolCall = await service.createCell({
    conversationId: 'chat',
    userId: 'alice',
    blockKey: 'tool-call_2',
  });
  await service.createCell({ conversationId: 'chat', userId: 'alice', blockKey: 'tool-call_9' });
  await service.createCell({ conversationId: 'other', userId: 'alice', blockKey: 'tool-call_2' });
  const source = {
    conversationId: 'chat',
    user: 'alice',
    snapshotFiles: false,
    messages: [
      {
        content: [
          { type: 'tool_call', tool_call: { id: 'call_1', output: `[cell_id: "${shown.id}"]` } },
          { type: 'tool_call', tool_call: { id: 'call_2' } },
        ],
      },
    ],
  };
  const sharing = createNoteService({
    models,
    getConversationModel: () => undefined,
    getSharedLinkSource: async (shareId) => (shareId === 'share1' ? source : null),
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });

  const scope = await sharing.getShareScope('share1');
  expect([...(scope?.cellIds ?? [])].sort()).toEqual([shown.id, byToolCall.id].sort());
  expect(scope?.includeFiles).toBe(false);
  expect(await sharing.getShareScope('gone')).toBeNull();
});

describe("findOrCreateCell: a cell belongs to its message's note", () => {
  const saved: Record<string, string> = { 'msg-a': 'note-a' };
  const getMessageConversation = jest.fn(async (messageId: string) => saved[messageId] ?? null);
  const guarded = createNoteService({
    models,
    getConversationModel: () => undefined,
    getMessageConversation,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
  });
  const input = (conversationId: string, messageId: string) => ({
    conversationId,
    userId: 'alice',
    messageId,
    blockKey: 'tool-call_1',
    content: 'x',
  });
  const create = async (conversationId: string, messageId: string) =>
    (await guarded.findOrCreateCell(input(conversationId, messageId)))!;

  it("refuses a cell for another note's message and creates nothing", async () => {
    await expect(create('note-b', 'msg-a')).rejects.toMatchObject({
      status: 409,
      code: 'message_in_other_note',
    });
    expect(getMessageConversation).toHaveBeenCalledWith('msg-a', 'alice');
    expect(await models.NoteCell.countDocuments({})).toBe(0);
    expect(await models.NoteCellRevision.countDocuments({})).toBe(0);
  });

  it("creates the cell in the message's own note", async () => {
    const cell = await create('note-a', 'msg-a');
    expect(cell.conversationId).toBe('note-a');
  });

  it('creates the cell for a message not saved yet', async () => {
    const cell = await create('note-b', 'msg-streaming');
    expect(cell.conversationId).toBe('note-b');
  });

  it('finds an existing cell without looking the message up', async () => {
    const cell = await create('note-a', 'msg-a');
    getMessageConversation.mockClear();

    const same = await create('note-a', 'msg-a');

    expect(same.id).toBe(cell.id);
    expect(getMessageConversation).not.toHaveBeenCalled();
  });

  it("finds the agent's cell of a stopped answer, also beside an empty cell made before", async () => {
    const empty = await create('note-a', 'msg-a');
    const ran = await guarded.createCell({
      conversationId: 'note-a',
      userId: 'alice',
      blockKey: 'tool-call_1',
      content: 'x',
    });
    expect((await create('note-a', 'msg-streaming')).id).toBe(ran.id);

    await models.NoteCell.updateOne(
      { _id: ran.id },
      { latestExecutionId: new mongoose.Types.ObjectId() },
    );
    expect(empty.id).not.toBe(ran.id);
    expect((await create('note-a', 'msg-a')).id).toBe(ran.id);
    expect(await models.NoteCell.countDocuments({})).toBe(2);
  });

  it('creates a missing cell only when canCreate agrees, and finds one without asking', async () => {
    const refuse = jest.fn(async () => false);

    expect(await guarded.findOrCreateCell(input('note-a', 'msg-a'), refuse)).toBeNull();
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(await models.NoteCell.countDocuments({})).toBe(0);

    const cell = await create('note-a', 'msg-a');
    refuse.mockClear();

    const found = await guarded.findOrCreateCell(input('note-a', 'msg-a'), refuse);
    expect(found?.id).toBe(cell.id);
    expect(refuse).not.toHaveBeenCalled();
  });
});

test('reports each change to a note through onEvent, by the page and by the agent', async () => {
  const onEvent = jest.fn();
  status.mockImplementation(async () =>
    finished({ success: true, stdout: '42', files: [{ path: 'results/out.csv', bytes: 3 }] }),
  );
  const ownedByAlice = {
    findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'c1', user: 'alice' }) }) }),
  } as unknown as ReturnType<NoteDependencies['getConversationModel']>;
  const notes = createNoteService({
    models,
    getConversationModel: () => ownedByAlice,
    bridgeConversationFiles: bridge,
    startExecution: start,
    getExecutionStatus: status,
    pollSleep: () => new Promise((resolve) => setImmediate(resolve)),
    fetchArtifactFromEngine: artifact,
    signalCancel: cancel,
    onEvent,
  });
  const owner = { conversationId: 'chat', userId: 'alice' };

  const cell = await notes.createCell({ ...owner, content: 'x <- 1' });
  const revision = await notes.appendRevision({ ...owner, cellId: cell.id, content: 'x <- 2' });
  const execution = await notes.executeCell({ ...owner, cellId: cell.id });
  await notes.waitForExecution(execution.id);
  const { artifacts } = await notes.getExecution('chat', 'alice', cell.id, execution.id);
  const output = artifacts.find((item) => item.artifactType === 'console')!;
  await notes.getArtifactContent('chat', 'alice', cell.id, execution.id, output.id);

  const ids = { ...owner, cellId: cell.id };
  expect(onEvent.mock.calls).toEqual([
    ['note.cell.created', { ...ids, language: 'r' }],
    ['note.cell.revised', { ...ids, revisionId: revision.id, language: 'r' }],
    ['note.cell.executed', { ...ids, executionId: execution.id, language: 'r' }],
    [
      'note.execution.finished',
      { ...ids, executionId: execution.id, status: 'completed', files: ['results/out.csv'] },
    ],
    ['note.artifact.read', { ...ids, path: output.relativePath, download: false }],
  ]);

  onEvent.mockClear();
  await notes.runAgentCell({ conversationId: 'chat', code: 'print(1)', toolCallId: 'call_1' });
  const agentCell = await notes.getCellByBlockKey('chat', 'alice', 'tool-call_1');
  await notes.runAgentCell({ conversationId: 'chat', code: 'print(2)', cellId: agentCell.id });

  expect(onEvent.mock.calls.map(([event, payload]) => [event, payload.cellId])).toEqual([
    ['note.cell.created', agentCell.id],
    ['note.cell.executed', agentCell.id],
    ['note.execution.finished', agentCell.id],
    ['note.cell.revised', agentCell.id],
    ['note.cell.executed', agentCell.id],
    ['note.execution.finished', agentCell.id],
  ]);
});
