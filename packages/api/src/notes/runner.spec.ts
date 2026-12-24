import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { NoteEngineStatus } from './contracts';
import { createEngineRunner, safetyStopSeconds, INTERRUPTED_MESSAGE } from './runner';
import models from '../../../../api/server/services/NoteCells/models';
import { createEventStore } from './events';

let mongo: MongoMemoryServer;
const start = jest.fn(async () => ({ phase: 'waiting_for_slot' as const }));
const status = jest.fn<Promise<NoteEngineStatus | null>, [{ offset: number }]>();
const signalCancel = jest.fn(async () => {});
const runner = createEngineRunner(
  {
    models,
    startExecution: start,
    getExecutionStatus: status,
    signalCancel,
    pollSleep: async () => {},
  },
  createEventStore(models).appendEvent,
);

/** Answers the status requests in order; the last answer repeats. */
function engineAnswers(answers: (NoteEngineStatus | null | Error)[]) {
  const queue = [...answers];
  status.mockImplementation(async () => {
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
}

async function makeExecution(fields: Record<string, unknown> = {}) {
  const execution = await models.NoteCellExecution.create({
    cellId: new Types.ObjectId(),
    revisionId: new Types.ObjectId(),
    conversationId: 'note',
    user: 'alice',
    status: 'running',
    ...fields,
  });
  return {
    executionId: String(execution._id),
    conversationId: 'note',
    timeoutSeconds: 600,
    language: 'r',
    userId: 'alice',
  };
}

async function phaseEvents(executionId: string) {
  const events = await models.NoteExecutionEvent.find({ executionId }).sort({ sequence: 1 });
  return events.map(
    (event: { sequence: number; eventType: string; payload: { phase: string } }) => [
      event.sequence,
      event.eventType,
      event.payload.phase,
    ],
  );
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
});

test('starts the cell without waiting and follows it to its result', async () => {
  const input = await makeExecution();
  const result = { success: true, stdout: 'ab', book_refs: { sections: [] } };
  engineAnswers([
    { phase: 'starting_r', phase_started_at: '2026-11-22T10:00:00Z', next_offset: 0 },
    {
      phase: 'running',
      phase_started_at: '2026-11-22T10:00:05Z',
      started_at: '2026-11-22T10:00:05Z',
      output: 'a',
      next_offset: 1,
    },
    { phase: 'running', started_at: '2026-11-22T10:00:05Z', output: 'b', next_offset: 2 },
    { phase: 'done', done: true, next_offset: 2, result },
  ]);

  expect(await runner.run({ ...input, code: 'cat("ab")' })).toEqual(result);

  expect(start).toHaveBeenCalledWith({
    code: 'cat("ab")',
    language: 'r',
    threadId: 'note',
    executionId: input.executionId,
    timeoutSeconds: 600,
    userId: 'alice',
  });
  expect(status.mock.calls.map(([call]) => call.offset)).toEqual([0, 0, 1, 2]);
  const record = await models.NoteCellExecution.findById(input.executionId);
  expect(record.phase).toBe('done');
  expect(record.stdout).toBe('ab');
  expect(record.rStartedAt).toEqual(new Date('2026-11-22T10:00:05Z'));
  expect(await phaseEvents(input.executionId)).toEqual([
    [1, 'phase', 'waiting_for_slot'],
    [2, 'phase', 'starting_r'],
    [3, 'phase', 'running'],
    [4, 'phase', 'done'],
  ]);
});

test('the phase carries the time the engine entered it', async () => {
  const input = await makeExecution();
  engineAnswers([{ phase: 'starting_pod', phase_started_at: 1795341600 }, null]);
  await runner.run({ ...input, code: '1' });
  const events = await models.NoteExecutionEvent.find({ executionId: input.executionId }).sort({
    sequence: 1,
  });
  expect(events[1].payload).toEqual({
    phase: 'starting_pod',
    phaseStartedAt: new Date(1795341600 * 1000),
  });
});

test('a run the engine does not know is interrupted', async () => {
  const input = await makeExecution();
  engineAnswers([null]);
  expect(await runner.run({ ...input, code: '1' })).toEqual({
    success: false,
    interrupted: true,
    error: INTERRUPTED_MESSAGE,
    markdown: INTERRUPTED_MESSAGE,
  });
  expect((await models.NoteCellExecution.findById(input.executionId)).phase).toBe('interrupted');
});

test('a run the engine reports as interrupted ends with the same result', async () => {
  const input = await makeExecution();
  engineAnswers([{ phase: 'interrupted' }]);
  expect(await runner.run({ ...input, code: '1' })).toMatchObject({ interrupted: true });
  expect(await phaseEvents(input.executionId)).toEqual([
    [1, 'phase', 'waiting_for_slot'],
    [2, 'phase', 'interrupted'],
  ]);
});

test('the safety stop cancels the run on the engine and reports a timeout', async () => {
  // A limit that puts the safety stop at zero seconds, so the first check fires it.
  const input = { ...(await makeExecution()), timeoutSeconds: -safetyStopSeconds(0) };
  engineAnswers([{ phase: 'running', started_at: '2026-11-22T10:00:00Z' }]);
  const result = await runner.run({ ...input, code: 'Sys.sleep(Inf)' });
  expect(signalCancel).toHaveBeenCalledWith('note', input.executionId);
  expect(result).toMatchObject({ success: false, timed_out: true });
  expect(status).toHaveBeenCalledTimes(1);
});

describe('a cell that waits behind the other cells of its note', () => {
  const MINUTE = 60_000;
  const realNow = Date.now;
  let passed = 0;
  /** Each status request comes a minute after the one before it. */
  const minutely = createEngineRunner(
    {
      models,
      startExecution: start,
      getExecutionStatus: status,
      signalCancel,
      pollSleep: async () => {
        passed += MINUTE;
      },
    },
    createEventStore(models).appendEvent,
  );
  const times = (count: number, answer: NoteEngineStatus) => Array(count).fill(answer);
  const waiting: NoteEngineStatus = { phase: 'waiting_for_cell' };
  const running: NoteEngineStatus = { phase: 'running', started_at: '2026-11-22T10:00:00Z' };

  beforeEach(() => {
    passed = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + passed);
  });
  afterEach(() => {
    jest.mocked(Date.now).mockRestore();
  });

  test('runs when its turn comes, however long the cells before it took', async () => {
    const input = await makeExecution();
    engineAnswers([
      ...times(45, waiting),
      ...times(9, running),
      { phase: 'done', done: true, result: { success: true } },
    ]);
    expect(await minutely.run({ ...input, code: '1' })).toEqual({ success: true });
    expect(signalCancel).not.toHaveBeenCalled();
  });

  test('is stopped by the time R has run it, not by the time it waited', async () => {
    const input = await makeExecution();
    engineAnswers([...times(45, waiting), running]);
    const result = await minutely.run({ ...input, code: 'Sys.sleep(Inf)' });
    expect(result).toMatchObject({ success: false, timed_out: true });
    expect(Math.round(result.stopped_after_seconds! / 60)).toBe(15);
    expect(signalCancel).toHaveBeenCalledWith('note', input.executionId);
  });

  test('is closed after six hours when R never gets to it', async () => {
    const input = await makeExecution();
    engineAnswers([waiting]);
    expect(await minutely.run({ ...input, code: '1' })).toEqual({
      success: false,
      timed_out: true,
      error: 'Stopped after waiting 6 hours',
    });
    expect(signalCancel).toHaveBeenCalledWith('note', input.executionId);
  });
});

test('a cell cancelled before the engine got it is not started', async () => {
  const input = await makeExecution({ cancelRequested: true });
  expect(await runner.run({ ...input, code: '1' })).toMatchObject({ cancelled: true });
  expect(start).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
});

test('a cancel the engine has not seen is sent again', async () => {
  const input = await makeExecution({ cancelRequested: true });
  engineAnswers([
    { phase: 'running', cancel_requested: false },
    { phase: 'running', cancel_requested: true },
    { phase: 'done', done: true, result: { success: false, cancelled: true } },
  ]);
  expect(await runner.resume(input)).toEqual({ success: false, cancelled: true });
  expect(signalCancel).toHaveBeenCalledTimes(1);
});

test('one failed status request does not end the run', async () => {
  const input = await makeExecution();
  engineAnswers([
    new Error('Engine HTTP 502'),
    { phase: 'done', done: true, result: { success: true } },
  ]);
  expect(await runner.run({ ...input, code: '1' })).toEqual({ success: true });
});

test('an engine that keeps failing ends the run with its error', async () => {
  const input = await makeExecution();
  engineAnswers([new Error('Engine HTTP 502')]);
  await expect(runner.run({ ...input, code: '1' })).rejects.toThrow('Engine HTTP 502');
});

const UNREACHABLE = 'Could not reach the notes engine at engine.test.';

function runnerNamingTheEngine() {
  return createEngineRunner(
    {
      models,
      startExecution: start,
      getExecutionStatus: status,
      signalCancel,
      pollSleep: async () => {},
      engineUnreachableError: (cause) => new Error(UNREACHABLE, { cause }),
    },
    createEventStore(models).appendEvent,
  );
}

test('an engine that keeps failing ends the run saying it could not be reached', async () => {
  const input = await makeExecution();
  const failure = new Error('Engine HTTP 502');
  engineAnswers([failure]);
  const error = await runnerNamingTheEngine()
    .run({ ...input, code: '1' })
    .catch((err) => err);
  expect(error.message).toBe(UNREACHABLE);
  expect(error.cause).toBe(failure);
  expect(status).toHaveBeenCalledTimes(40);
  expect(await phaseEvents(input.executionId)).toEqual([
    [1, 'phase', 'waiting_for_slot'],
    [2, 'phase', 'engine_not_answering'],
  ]);
});

test('after three failed status requests the cell says the engine is not answering', async () => {
  const input = await makeExecution();
  const failure = new Error('fetch failed');
  engineAnswers([
    failure,
    failure,
    failure,
    failure,
    { phase: 'running' },
    { phase: 'done', done: true, result: { success: true } },
  ]);
  expect(await runner.run({ ...input, code: '1' })).toEqual({ success: true });
  expect(await phaseEvents(input.executionId)).toEqual([
    [1, 'phase', 'waiting_for_slot'],
    [2, 'phase', 'engine_not_answering'],
    [3, 'phase', 'running'],
    [4, 'phase', 'done'],
  ]);
});

test('two failed status requests leave the phase alone', async () => {
  const input = await makeExecution();
  const failure = new Error('fetch failed');
  engineAnswers([failure, failure, { phase: 'done', done: true, result: { success: true } }]);
  await runner.run({ ...input, code: '1' });
  expect(await phaseEvents(input.executionId)).toEqual([
    [1, 'phase', 'waiting_for_slot'],
    [2, 'phase', 'done'],
  ]);
});

test('resuming reads the console from the start and repeats no phase event', async () => {
  const input = await makeExecution({ phase: 'running', stdout: 'old' });
  engineAnswers([
    { phase: 'running', output: 'old and new', next_offset: 11 },
    { phase: 'done', done: true, result: { success: true } },
  ]);
  await runner.resume(input);
  expect(start).not.toHaveBeenCalled();
  expect(status.mock.calls[0][0].offset).toBe(0);
  expect((await models.NoteCellExecution.findById(input.executionId)).stdout).toBe('old and new');
  expect(await phaseEvents(input.executionId)).toEqual([[1, 'phase', 'done']]);
});
