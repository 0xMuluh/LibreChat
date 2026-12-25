import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { NoteEngineResult, NoteEngineStatus } from './contracts';
import {
  buildNoteArtifacts,
  labelEngineFiles,
  createAgentCellRunner,
  createNoteAgentLifecycle,
} from './agent';
import models from '../../../../api/server/services/NoteCells/models';
import { createEngineRunner, INTERRUPTED_MESSAGE } from './runner';
import { createEventStore } from './events';
import { setNotesConfig } from './mcp';
const lifecycle = createNoteAgentLifecycle(models);
let mongo: MongoMemoryServer;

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
});

const R_RESTARTED =
  'R was restarted, so objects made since the session was last saved are gone. Run the earlier cells again to recreate them.';
const SESSION_KEPT =
  'Objects from earlier cells are still there. Check any objects this cell was changing.';

test('saves one revision and a complete result with bulk artifacts, without polling', async () => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'print(42)');
  const revisions = await models.NoteCellRevision.find({ cellId: saved.cellId });
  expect(revisions).toHaveLength(1);
  expect(revisions[0].content).toBe('print(42)');
  const cell = await models.NoteCell.findById(saved.cellId);
  expect(String(cell.latestExecutionId)).toBe(saved.executionId);
  const inserts = jest.spyOn(models.NoteExecutionArtifact, 'insertMany');
  const result = await lifecycle.finish('test-conversation', saved.executionId, {
    success: true,
    stdout: '42',
    markdown: '42',
    run_dir: 'runs/test',
    plots: ['http://engine/projects/test-conversation/runs/test/plots/1.png'],
    tables: [{ file: 'table.csv', markdown: '| x |', rows: 1, cols: 1 }],
  });
  expect(result.status).toBe('completed');
  expect(inserts).toHaveBeenCalledTimes(1);
  expect(
    await models.NoteExecutionArtifact.countDocuments({ executionId: saved.executionId }),
  ).toBe(3);
  expect((await models.NoteCellExecution.findById(saved.executionId)).stdout).toBe('42');
  await lifecycle.finish('test-conversation', saved.executionId, { success: true });
  expect(inserts).toHaveBeenCalledTimes(1);
});

test('registers each file the run wrote once, as a download', () => {
  const execution = {
    _id: new mongoose.Types.ObjectId(),
    conversationId: 'convo',
    user: 'user',
  };
  const engine = 'http://engine/projects/convo';
  const artifacts = buildNoteArtifacts(execution, {
    run_dir: 'runs/r1',
    plots: [`${engine}/runs/r1/plots/1.png`],
    files: [
      {
        path: 'results/summary.csv',
        bytes: 12288,
        mtime_ns: 1765263600500000000,
        url: `${engine}/results/summary.csv`,
      },
      { path: 'report.pdf', bytes: 2048 },
      { path: 'fits/model.rds', bytes: 900, url: `${engine}/fits/model.rds` },
      { path: 'counts.h5ad', bytes: 4096, url: `${engine}/counts.h5ad` },
      { path: 'unknown.xyz', url: `${engine}/unknown.xyz` },
      { path: 'my results.tsv', bytes: 5, url: `${engine}/my%20results.tsv` },
      { url: `${engine}/tree%20final.nwk`, bytes: 7 },
      // Already a plot, a repeat, and paths that leave the note folder.
      { path: 'runs/r1/plots/1.png', bytes: 10, url: `${engine}/runs/r1/plots/1.png` },
      { path: 'report.pdf', bytes: 2048 },
      { path: '../other/secret.csv', bytes: 1 },
      { path: '/etc/passwd', bytes: 1 },
    ],
  });
  const files = artifacts.filter((artifact) => artifact.artifactType === 'file');
  expect(
    files.map(({ relativePath, mimeType, byteSize }) => [relativePath, mimeType, byteSize]),
  ).toEqual([
    ['results/summary.csv', 'text/csv', 12288],
    ['report.pdf', 'application/pdf', 2048],
    ['fits/model.rds', 'application/x-r-rds', 900],
    ['counts.h5ad', 'application/x-hdf5', 4096],
    ['unknown.xyz', 'application/octet-stream', 0],
    ['my results.tsv', 'text/tab-separated-values', 5],
    ['tree final.nwk', 'text/plain', 7],
  ]);
  expect(files.every((file) => file.executionId === execution._id && file.user === 'user')).toBe(
    true,
  );
  // The engine's modification time, kept to tell a later download that the file was replaced.
  expect(files[0].modifiedAt?.getTime()).toBe(1765263600500);
  expect(files[1].modifiedAt).toBeNull();
});

test('registers each interactive output the run saved', () => {
  const execution = {
    _id: new mongoose.Types.ObjectId(),
    conversationId: 'convo',
    user: 'user',
  };
  const engine = 'http://engine/projects/convo';
  const artifacts = buildNoteArtifacts(execution, {
    run_dir: 'runs/r1',
    widgets: [
      { file: 'widget_001.html', bytes: 420000, url: `${engine}/runs/r1/widgets/widget_001.html` },
      // The engine named the file but not its URL.
      { file: 'widget_002.html' },
    ],
  });
  expect(
    artifacts.map(({ artifactType, relativePath, mimeType, byteSize }) => [
      artifactType,
      relativePath,
      mimeType,
      byteSize,
    ]),
  ).toEqual([
    ['widget', 'runs/r1/widgets/widget_001.html', 'text/html', 420000],
    ['widget', 'runs/r1/widgets/widget_002.html', 'text/html', 0],
  ]);
});

test('tells the agent the figure is under the cell rather than at an engine URL', () => {
  expect(
    labelEngineFiles(
      '[Interactive output](http://engine/projects/c/runs/r1/widgets/widget_001.html)',
    ),
  ).toBe('Interactive figure (shown under the cell)');
});

test('saves file artifacts and whether the engine left files out', async () => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'write.csv(x, "x.csv")');
  await lifecycle.finish('test-conversation', saved.executionId, {
    success: true,
    files: [{ path: 'x.csv', bytes: 10, url: 'http://engine/projects/test-conversation/x.csv' }],
    files_truncated: true,
  });
  const stored = await models.NoteExecutionArtifact.find({ executionId: saved.executionId });
  expect(stored.map((artifact) => [artifact.artifactType, artifact.relativePath])).toEqual([
    ['file', 'x.csv'],
  ]);
  expect((await models.NoteCellExecution.findById(saved.executionId)).filesTruncated).toBe(true);
});

test.each([
  [{ success: false, error: 'R failed' }, 'failed'],
  [{ success: false, timed_out: true }, 'timed_out'],
  [{ success: false, cancelled: true }, 'cancelled'],
] as const)('persists terminal outcome %s', async (result, status) => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'code');
  expect(await lifecycle.finish('test-conversation', saved.executionId, result)).toMatchObject({
    status,
  });
  expect((await models.NoteCellExecution.findById(saved.executionId)).status).toBe(status);
});

test('rejects another conversation and preserves cancellation event history', async () => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'code');
  await expect(lifecycle.finish('another-conversation', saved.executionId, {})).rejects.toThrow(
    'Execution not found',
  );
  await models.NoteExecutionEvent.create({
    executionId: saved.executionId,
    conversationId: 'test-conversation',
    sequence: 2,
    eventType: 'cancel_requested',
    status: 'running',
  });
  await lifecycle.finish('test-conversation', saved.executionId, {
    success: false,
    cancelled: true,
  });
  const events = await models.NoteExecutionEvent.find({ executionId: saved.executionId }).sort({
    sequence: 1,
  });
  expect(events.map((event: { eventType: string }) => event.eventType)).toEqual([
    'running',
    'cancel_requested',
    'cancelled',
  ]);
});

test('updates existing cell in place when targetCellId is provided', async () => {
  const initial = await lifecycle.start('test-conversation', 'test-user', 'x <- 1');
  await lifecycle.finish('test-conversation', initial.executionId, {
    success: false,
    error: 'syntax error',
  });

  // Update in place
  const updated = await lifecycle.start(
    'test-conversation',
    'test-user',
    'x <- 2',
    180,
    initial.cellId,
    'tool-call_2',
  );
  expect(updated.cellId).toBe(initial.cellId);
  expect(updated.revisionId).not.toBe(initial.revisionId);
  expect(updated.executionId).not.toBe(initial.executionId);

  const revisions = await models.NoteCellRevision.find({ cellId: initial.cellId }).sort({
    revision: 1,
  });
  expect(revisions).toHaveLength(2);
  expect(revisions[0].revision).toBe(1);
  expect(revisions[0].content).toBe('x <- 1');
  expect(revisions[1].revision).toBe(2);
  expect(revisions[1].content).toBe('x <- 2');

  const executions = await models.NoteCellExecution.find({ cellId: initial.cellId }).sort({
    attempt: 1,
  });
  expect(executions).toHaveLength(2);
  expect(executions[0].attempt).toBe(1);
  expect(executions[1].attempt).toBe(2);

  const cell = await models.NoteCell.findById(initial.cellId);
  expect(String(cell.latestRevisionId)).toBe(updated.revisionId);
  expect(String(cell.latestExecutionId)).toBe(updated.executionId);
  expect(cell.blockKey).toBe('tool-call_2');
});

test('a new cell is stored under the block key it is started with', async () => {
  const saved = await lifecycle.start(
    'test-conversation',
    'test-user',
    'x <- 1',
    600,
    undefined,
    'tool-call_1',
  );
  expect((await models.NoteCell.findById(saved.cellId)).blockKey).toBe('tool-call_1');
  const execution = await models.NoteCellExecution.findById(saved.executionId);
  expect(execution.timeoutSeconds).toBe(600);
});

test('stores the book references', async () => {
  const done = await lifecycle.start('test-conversation', 'test-user', 'code');
  const bookRefs = { sections: [{ book: 'OMA', title: 'Alpha diversity' }], missing: [] };
  await lifecycle.finish('test-conversation', done.executionId, {
    success: true,
    book_refs: bookRefs,
  });
  expect((await models.NoteCellExecution.findById(done.executionId)).bookRefs).toEqual(bookRefs);
});

describe('what a stopped cell says', () => {
  afterEach(() => setNotesConfig(undefined));

  /** Ends a cell with the engine's answer; `run` is what the record held by then. */
  async function ending(
    result: NoteEngineResult,
    run: { rStartedAt?: Date; cancelRequested?: boolean } = {},
    language = 'r',
  ) {
    setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
    const { executionId } = await lifecycle.start(
      'test-conversation',
      'test-user',
      'code',
      600,
      undefined,
      undefined,
      undefined,
      language,
    );
    await models.NoteCellExecution.updateOne({ _id: executionId }, { $set: run });
    await lifecycle.finish('test-conversation', executionId, result);
    const { status, error } = await models.NoteCellExecution.findById(executionId);
    return [status, error];
  }
  const started = { rStartedAt: new Date() };
  const cancelledAfterStart = { ...started, cancelRequested: true };

  test('its session was restarted when R was running it', async () => {
    const cancelled = { success: false, cancelled: true, error: 'Cell execution cancelled' };
    expect(await ending(cancelled, cancelledAfterStart)).toEqual([
      'cancelled',
      `Cancelled. ${R_RESTARTED}`,
    ]);
    const timedOut = {
      success: false,
      timed_out: true,
      error: 'Cell execution exceeded its timeout',
    };
    expect(await ending(timedOut, started)).toEqual([
      'timed_out',
      `Stopped after 10:00. ${R_RESTARTED}`,
    ]);
    expect(await ending({ ...timedOut, stopped_after_seconds: 75 }, started)).toEqual([
      'timed_out',
      `Stopped after 1:15. ${R_RESTARTED}`,
    ]);
  });

  test('its objects are still there when the engine kept the session', async () => {
    const cancelled = { success: false, cancelled: true, session_kept: true };
    expect(await ending(cancelled, cancelledAfterStart)).toEqual([
      'cancelled',
      `Cancelled. ${SESSION_KEPT}`,
    ]);
    const timedOut = { success: false, timed_out: true, session_kept: true };
    expect(await ending(timedOut, started)).toEqual([
      'timed_out',
      `Stopped after 10:00. ${SESSION_KEPT}`,
    ]);
    // Cancelled while the engine was already stopping it at its time limit.
    expect(await ending(timedOut, cancelledAfterStart)).toEqual([
      'cancelled',
      `Cancelled. ${SESSION_KEPT}`,
    ]);
    expect(await ending({ ...cancelled, session_kept: false }, cancelledAfterStart)).toEqual([
      'cancelled',
      `Cancelled. ${R_RESTARTED}`,
    ]);
    // Withdrawn before R began it.
    expect(await ending(cancelled)).toEqual(['cancelled', 'Cancelled. The cell did not run.']);
  });

  test('a Python cell names Python', async () => {
    const restarted = R_RESTARTED.replace(/^R /, 'Python ');
    expect(await ending({ success: false, cancelled: true }, started, 'python')).toEqual([
      'cancelled',
      `Cancelled. ${restarted}`,
    ]);
    expect(await ending({ success: false, timed_out: true }, started, 'python')).toEqual([
      'timed_out',
      `Stopped after 10:00. ${restarted}`,
    ]);
    expect(await ending({ success: true }, cancelledAfterStart, 'python')).toEqual([
      'cancelled',
      'Cancelled, but Python had already finished the cell, so nothing was lost.',
    ]);
  });

  test('nothing was lost when R had finished the cell before the cancel reached it', async () => {
    const finished = [
      'cancelled',
      'Cancelled, but R had already finished the cell, so nothing was lost.',
    ];
    expect(await ending({ success: true }, cancelledAfterStart)).toEqual(finished);
    const stoppedAtAnError = { success: false, error: 'object not found', done: { status: 'ok' } };
    expect(await ending(stoppedAtAnError, cancelledAfterStart)).toEqual(finished);
  });

  test('it did not run when R never got to it', async () => {
    expect(await ending({ success: false, cancelled: true })).toEqual([
      'cancelled',
      'Cancelled. The cell did not run.',
    ]);
    const notStarted = {
      success: false,
      timed_out: true,
      error: 'R did not start within 300 seconds',
    };
    expect(await ending(notStarted)).toEqual([
      'timed_out',
      'R did not start within 300 seconds. The cell did not run.',
    ]);
  });

  test('a cancelled cell that ended some other way names that', async () => {
    const lost = { success: false, error: 'Could not reach the notes engine at engine.test.' };
    expect(await ending(lost, cancelledAfterStart)).toEqual([
      'cancelled',
      'Cancelled. Could not reach the notes engine at engine.test.',
    ]);
  });
});

test('a cancel the user asked for stands when the engine result arrives after it', async () => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'code');
  await models.NoteCellExecution.updateOne(
    { _id: saved.executionId },
    { $set: { cancelRequested: true } },
  );
  expect(
    await lifecycle.finish('test-conversation', saved.executionId, { success: true }),
  ).toMatchObject({ status: 'cancelled' });
});

test('a cancelled run keeps the console text read while it ran', async () => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'code');
  await models.NoteCellExecution.updateOne(
    { _id: saved.executionId },
    { $set: { stdout: 'Working, second 1\nWorking, second 2\n', rStartedAt: new Date() } },
  );
  await lifecycle.finish('test-conversation', saved.executionId, {
    success: false,
    cancelled: true,
    stdout: '[Kernel Cancelled]: Cell execution cancelled',
  });
  const execution = await models.NoteCellExecution.findById(saved.executionId);
  expect(execution.status).toBe('cancelled');
  expect(execution.stdout).toBe('Working, second 1\nWorking, second 2\n');
});

test('an interrupted run fails with the restart wording and keeps the console read so far', async () => {
  const saved = await lifecycle.start('test-conversation', 'test-user', 'code');
  await models.NoteCellExecution.updateOne(
    { _id: saved.executionId },
    { $set: { stdout: 'half way', phase: 'interrupted' } },
  );
  expect(
    await lifecycle.finish('test-conversation', saved.executionId, {
      success: false,
      interrupted: true,
      error: INTERRUPTED_MESSAGE,
    }),
  ).toEqual({ status: 'failed' });
  const execution = await models.NoteCellExecution.findById(saved.executionId);
  expect(execution.error).toBe('Interrupted by a server restart. Run the cell again.');
  expect(execution.phase).toBe('interrupted');
  expect(execution.stdout).toBe('half way');
  const last = await models.NoteExecutionEvent.findOne({ executionId: saved.executionId }).sort({
    sequence: -1,
  });
  expect(last.payload).toEqual({ error: INTERRUPTED_MESSAGE });
});

describe('agent cells run through OmicsBase', () => {
  const bridge = jest.fn(async () => {});
  const start = jest.fn(async () => ({ phase: 'starting_r' as const }));
  const status = jest.fn<Promise<NoteEngineStatus | null>, []>();
  const cancelExecution = jest.fn(async () => {});
  const track = jest.fn();
  const run = createAgentCellRunner({
    lifecycle,
    resolveUser: async (conversationId) => (conversationId === 'note' ? 'alice' : null),
    bridgeConversationFiles: bridge,
    engine: createEngineRunner(
      {
        models,
        startExecution: start,
        getExecutionStatus: status,
        signalCancel: jest.fn(async () => {}),
        pollSleep: () => new Promise((resolve) => setImmediate(resolve)),
      },
      createEventStore(models).appendEvent,
    ),
    cancelExecution,
    track,
  });
  const engineReturns = (result: NoteEngineResult) =>
    status.mockResolvedValue({ phase: 'done', done: true, result });
  afterEach(() => {
    jest.clearAllMocks();
    setNotesConfig(undefined);
  });

  test('saves the cell, runs it on the engine under its execution and saves the result', async () => {
    engineReturns({
      success: true,
      stdout: '42',
      markdown: '[1] 42',
      run_dir: 'runs/a',
      plots: ['http://engine/projects/note/runs/a/plots/1.png'],
      book_refs: { sections: [] },
    });
    const text = await run({ conversationId: 'note', code: 'print(42)' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(bridge).toHaveBeenCalledWith('note', 'alice');
    expect(start).toHaveBeenCalledWith({
      code: 'print(42)',
      language: 'r',
      threadId: 'note',
      executionId: String(execution._id),
      timeoutSeconds: 600,
      userId: 'alice',
    });
    expect(execution.status).toBe('completed');
    expect(execution.user).toBe('alice');
    expect(execution.phase).toBe('done');
    expect(execution.bookRefs).toEqual({ sections: [] });
    expect(await models.NoteExecutionArtifact.countDocuments({ executionId: execution._id })).toBe(
      2,
    );
    expect(text).toBe(
      `<!-- noteCell cellId=${execution.cellId} executionId=${execution._id} status=completed -->\n` +
        `[cell_id: "${execution.cellId}"]\n[1] 42`,
    );
    const events = await models.NoteExecutionEvent.find({ executionId: execution._id }).sort({
      sequence: 1,
    });
    expect(
      events.map((event: { eventType: string; payload?: { phase?: string } }) =>
        event.eventType === 'phase' ? event.payload?.phase : event.eventType,
      ),
    ).toEqual(['running', 'preparing_files', 'starting_r', 'done', 'completed']);
    expect(events.map((event: { sequence: number }) => event.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  test('tells the agent which files the run wrote, without changing the saved output', async () => {
    engineReturns({
      success: true,
      markdown: 'done',
      files: [
        { path: 'out/a b.csv', bytes: 3, url: 'http://engine/projects/note/out/a%20b.csv' },
        { path: 'fig.pdf', bytes: 9, url: 'http://engine/projects/note/fig.pdf' },
      ],
      files_truncated: true,
    });
    const text = await run({ conversationId: 'note', code: 'write.csv(x, "out/a b.csv")' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(text).toMatch(
      /\ndone\n\nFiles written \(offered for download under the cell\): out\/a b\.csv, fig\.pdf, and more$/,
    );
    expect(execution.markdown).toBe('done');
    expect(execution.filesTruncated).toBe(true);
  });

  test('stores the analysis choices with the code, and tells the agent of unadjusted p-values', async () => {
    engineReturns({ success: true, markdown: 'p = 0.01, 0.20' });
    const code = 'p <- sapply(genera, function(g) wilcox.test(x[g, ] ~ group)$p.value)';
    const choices = 'A Wilcoxon test per genus ([OMA › Differential abundance](https://oma/daa)).';
    const text = await run({ conversationId: 'note', code, choices: ` ${choices} ` });
    const revision = await models.NoteCellRevision.findOne({ conversationId: 'note' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(revision.choices).toBe(choices);
    expect(execution.choices).toBe(choices);
    expect(text).toContain('several p-values from wilcox.test() and none is adjusted');
  });

  test('saves and runs the cell in the language the agent chose; a rerun keeps it', async () => {
    setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
    engineReturns({ success: true, markdown: '42' });
    const text = await run({ conversationId: 'note', code: 'print(42)', language: 'python' });
    const revision = await models.NoteCellRevision.findOne({ conversationId: 'note' });
    expect(revision.language).toBe('python');
    expect(text).toContain('language=python status=completed -->');
    expect(start).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: 'print(42)', language: 'python', userId: 'alice' }),
    );
    await run({ conversationId: 'note', code: 'print(1)', cellId: String(revision.cellId) });
    const rerun = await models.NoteCellRevision.findOne({ conversationId: 'note', revision: 2 });
    expect(rerun.language).toBe('python');
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'python' }));
    await run({ conversationId: 'note', code: 'x <- 1', language: '' });
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'r' }));
  });

  test('refuses a language outside notes.languages without saving the cell', async () => {
    setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
    const text = await run({ conversationId: 'note', code: 'x', language: 'julia' });
    expect(text).toBe(
      'Could not save the code cell; it was not executed: Unknown cell language: julia. ' +
        'Notes run r, python.',
    );
    expect(await models.NoteCellRevision.countDocuments({})).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });

  test('runs R as before when only R is configured, whatever language the agent names', async () => {
    engineReturns({ success: true, markdown: '42' });
    const text = await run({ conversationId: 'note', code: 'print(42)', language: 'R' });
    expect(text).not.toContain('language=');
    const revision = await models.NoteCellRevision.findOne({ conversationId: 'note' });
    expect(revision.language).toBe('r');
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'r' }));
  });

  test('says nothing of p-values for a run that did not complete', async () => {
    engineReturns({ success: false, error: 'boom', markdown: 'Error: boom' });
    const text = await run({ conversationId: 'note', code: 't.test(a)\nt.test(b)' });
    const revision = await models.NoteCellRevision.findOne({ conversationId: 'note' });
    expect(revision.choices).toBeNull();
    expect(text).not.toContain('Multiple testing');
  });

  test('names plots for the agent instead of giving it engine URLs it would link', async () => {
    const plot =
      'https://omicsbase.utu.fi/omics-engine/projects/note/runs/cell_a/plots/plot_001.png';
    const markdown = `\`\`\`r\n[1] 42\n\`\`\`\n\n![Plot Output](${plot})`;
    engineReturns({ success: true, markdown, run_dir: 'runs/cell_a', plots: [plot] });
    const text = await run({ conversationId: 'note', code: 'plot(1)' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(text).toMatch(/\n```r\n\[1\] 42\n```\n\nPlot 1 \(shown under the cell\)$/);
    expect(text).not.toContain('/projects/');
    expect(execution.markdown).toBe(markdown);
  });

  test('the cell exists under the tool-call key while it runs', async () => {
    const seenWhileRunning: string[] = [];
    status.mockImplementation(async () => {
      const cell = await models.NoteCell.findOne({
        conversationId: 'note',
        blockKey: 'tool-call_abc',
      });
      seenWhileRunning.push(String(cell.latestExecutionId));
      return { phase: 'done', done: true, result: { success: true, markdown: 'ok' } };
    });
    await run({ conversationId: 'note', code: 'x <- 1', toolCallId: 'call_abc' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(seenWhileRunning).toEqual([String(execution._id)]);
    expect(track).toHaveBeenCalledWith(String(execution._id), expect.any(Promise));
  });

  test('rerunning a cell by its id adds a revision to the same cell', async () => {
    engineReturns({ success: true, markdown: 'ok' });
    await run({ conversationId: 'note', code: 'x <- 1' });
    const cell = await models.NoteCell.findOne({ conversationId: 'note' });
    await run({ conversationId: 'note', code: 'x <- 2', cellId: ` ${cell._id} ` });
    expect(await models.NoteCell.countDocuments({ conversationId: 'note' })).toBe(1);
    expect(await models.NoteCellRevision.countDocuments({ cellId: cell._id })).toBe(2);
  });

  test('a note that cannot be found is not run', async () => {
    const text = await run({ conversationId: 'missing', code: 'print(1)' });
    expect(text).toBe('Could not save the code cell; it was not executed: the note was not found');
    expect(start).not.toHaveBeenCalled();
    expect(await models.NoteCellExecution.countDocuments({})).toBe(0);
  });

  test('a cell asked for before a new note is saved runs under the user who asked', async () => {
    engineReturns({ success: true, markdown: 'ok' });
    const text = await run({ conversationId: 'new-note', code: 'print(1)', userId: 'bob' });
    expect(text).not.toContain('Could not save');
    expect(start).toHaveBeenCalled();
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'new-note' });
    expect(execution.user).toBe('bob');
  });

  test("another user's run in a saved note is refused, and nothing is saved", async () => {
    const text = await run({ conversationId: 'note', code: 'print(1)', userId: 'bob' });
    expect(text).toBe('Could not save the code cell; it was not executed: the note was not found');
    expect(start).not.toHaveBeenCalled();
    expect(await models.NoteCell.countDocuments({})).toBe(0);
  });

  test('a cell write an add-on refuses saves no cell and runs nothing', async () => {
    const engine = { run: jest.fn(), setPhase: jest.fn() };
    const checkWrite = jest.fn(async ({ kind }: { kind: string }) =>
      kind === 'note.execute' ? 'The note is signed off' : null,
    );
    const guarded = createAgentCellRunner({
      lifecycle,
      resolveUser: async () => 'alice',
      bridgeConversationFiles: bridge,
      engine: engine as unknown as Parameters<typeof createAgentCellRunner>[0]['engine'],
      cancelExecution,
      checkWrite,
    });

    const text = await guarded({ conversationId: 'note', code: 'print(1)' });

    expect(text).toBe('Could not save the code cell; it was not executed: The note is signed off');
    expect(checkWrite.mock.calls.map(([write]) => write)).toEqual([
      { userId: 'alice', conversationId: 'note', kind: 'note.revise' },
      { userId: 'alice', conversationId: 'note', kind: 'note.execute' },
    ]);
    expect(engine.run).not.toHaveBeenCalled();
    expect(await models.NoteCell.countDocuments({})).toBe(0);
  });

  test('files that cannot be copied close the cell without running R', async () => {
    bridge.mockRejectedValueOnce(new Error('Attachment permission denied'));
    const text = await run({ conversationId: 'note', code: 'print(1)' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(start).not.toHaveBeenCalled();
    expect(execution.status).toBe('failed');
    expect(execution.phase).toBe('preparing_files');
    expect(text).toContain('status=failed');
    expect(text).toContain('R was not executed: Attachment permission denied');
  });

  test('a cell the engine timed out tells the agent that R was restarted, as the page does', async () => {
    status.mockResolvedValue({
      phase: 'done',
      started_at: '2026-11-22T10:00:00Z',
      done: true,
      result: { success: false, timed_out: true, markdown: 'Cell execution timed out' },
    });
    const text = await run({ conversationId: 'note', code: 'Sys.sleep(999)' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(execution.status).toBe('timed_out');
    expect(execution.error).toBe(`Stopped after 10:00. ${R_RESTARTED}`);
    expect(text).toContain('status=timed_out');
    expect(text).toContain(`\nStopped after 10:00. ${R_RESTARTED}\n`);
    expect(text).toContain('Cell execution timed out');
  });

  test('a cell stopped in a session that was kept tells the agent so', async () => {
    status.mockResolvedValue({
      phase: 'done',
      started_at: '2026-11-22T10:00:00Z',
      done: true,
      result: { success: false, timed_out: true, session_kept: true },
    });
    const text = await run({ conversationId: 'note', code: 'Sys.sleep(999)' });
    expect(text).toContain('status=timed_out');
    expect(text).toContain(`\nStopped after 10:00. ${SESSION_KEPT}`);
    expect(text).not.toContain('restarted');
  });

  test('a cell cancelled as R finished it gives the agent its output and says nothing was lost', async () => {
    status.mockImplementation(async () => {
      await models.NoteCellExecution.updateMany({}, { $set: { cancelRequested: true } });
      return { phase: 'done', done: true, result: { success: true, markdown: '[1] 42' } };
    });
    const text = await run({ conversationId: 'note', code: 'print(42)' });
    expect(text).toMatch(
      /\nCancelled, but R had already finished the cell, so nothing was lost\.\n\n\[1\] 42$/,
    );
  });

  test('files that cannot be copied for a Python cell name Python', async () => {
    setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
    bridge.mockRejectedValueOnce(new Error('Attachment permission denied'));
    const text = await run({ conversationId: 'note', code: 'print(1)', language: 'python' });
    expect(text).toContain('Python was not executed: Attachment permission denied');
  });

  test('an engine that cannot be reached closes the cell as failed', async () => {
    start.mockRejectedValueOnce(new Error('Engine HTTP 503: down'));
    const text = await run({ conversationId: 'note', code: 'print(1)' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(execution.status).toBe('failed');
    expect(text).toContain('status=failed');
    expect(text).toContain('Execution failed: Engine HTTP 503: down');
  });

  test('a run the engine lost closes the cell as interrupted', async () => {
    status.mockResolvedValue(null);
    const text = await run({ conversationId: 'note', code: 'print(1)' });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(execution.status).toBe('failed');
    expect(execution.phase).toBe('interrupted');
    expect(text).toContain(INTERRUPTED_MESSAGE);
  });

  test('stopping the reply cancels the running cell on the engine', async () => {
    const controller = new AbortController();
    let cancelled = false;
    status.mockImplementation(async () =>
      cancelled
        ? {
            phase: 'done',
            done: true,
            result: { success: false, cancelled: true, markdown: 'Cell execution cancelled' },
          }
        : { phase: 'running', started_at: '2026-11-22T10:00:00Z' },
    );
    cancelExecution.mockImplementationOnce(async () => {
      cancelled = true;
    });
    const pending = run({
      conversationId: 'note',
      code: 'Sys.sleep(999)',
      signal: controller.signal,
    });
    while (!status.mock.calls.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    controller.abort();
    const text = await pending;
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(cancelExecution).toHaveBeenCalledWith(
      'note',
      'alice',
      String(execution.cellId),
      String(execution._id),
    );
    expect(execution.status).toBe('cancelled');
    expect(execution.error).toBe(`Cancelled. ${R_RESTARTED}`);
    expect(text).toContain('status=cancelled');
    expect(text).toContain(`Cancelled. ${R_RESTARTED}`);
  });

  test('a reply stopped before the engine call still cancels the cell', async () => {
    engineReturns({ success: false, cancelled: true, markdown: 'cancelled' });
    await run({ conversationId: 'note', code: 'print(1)', signal: AbortSignal.abort() });
    const execution = await models.NoteCellExecution.findOne({ conversationId: 'note' });
    expect(cancelExecution).toHaveBeenCalledWith(
      'note',
      'alice',
      String(execution.cellId),
      String(execution._id),
    );
  });
});

describe('labelEngineFiles', () => {
  const runDir = 'http://localhost:8001/projects/n1/runs/cell_b';

  test('labels engine plot and table URLs in images, links and bare text', () => {
    expect(
      labelEngineFiles(
        `![a](${runDir}/plots/p1.png)\n![b](${runDir}/plots/p2.png "t")\n` +
          `[again](<${runDir}/plots/p1.png>) and ${runDir}/tables/counts.csv`,
      ),
    ).toBe(
      'Plot 1 (shown under the cell)\nPlot 2 (shown under the cell)\n' +
        'Plot 1 (shown under the cell) and Table: counts.csv (shown under the cell)',
    );
  });

  test('leaves other links, images and note files alone', () => {
    const markdown =
      '[OMA](https://microbiome.github.io/OMA/) ![x](https://example.com/x.png) ' +
      '[site](https://omicsbase.utu.fi/omics-engine/projects/n1/site/index.html)';
    expect(labelEngineFiles(markdown)).toBe(markdown);
  });
});
