import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ExplainCompletion, ExplainDependencies } from './explain';
import type { Explanation } from './contracts';
import models from '../../../../api/server/services/NoteCells/models';
import {
  callsOn,
  checkRows,
  outputText,
  buildPrompt,
  ExplainError,
  createExplainer,
  multipleTestingFlag,
} from './explain';

const split = (code: string) => code.split('\n');

type Stored = { explanation?: Explanation | null } | null;

describe('callsOn', () => {
  it('names the calls on the lines, without package prefixes or comments', () => {
    const lines = split('x <- stats::wilcox.test(a, b) # p.adjust later\nif (x) print(x)');
    expect([...callsOn(lines, 1, 1)]).toEqual(['wilcox.test']);
    expect([...callsOn(lines, 2, 2)]).toEqual(['print']);
  });
});

describe('checkRows', () => {
  const lines = split(
    'tse <- transformAssay(tse, method = "clr", pseudocount = 1)\nres <- wilcox.test(x ~ g, data = df)',
  );

  it('keeps rows whose lines call a function they name, and only those functions', () => {
    const { rows, dropped } = checkRows(
      [
        {
          decision: 'CLR transform',
          first_line: 1,
          last_line: 1,
          functions: ['mia::transformAssay()', 'vegdist'],
          check: 'Pseudocount 1',
        },
      ],
      lines,
    );
    expect(dropped).toBe(0);
    expect(rows).toEqual([
      {
        decision: 'CLR transform',
        firstLine: 1,
        lastLine: 1,
        functions: ['transformAssay'],
        check: 'Pseudocount 1',
        source: 'model',
      },
    ]);
  });

  it('drops rows with lines that do not exist or do not call what they name', () => {
    const { rows, dropped } = checkRows(
      [
        { decision: 'Wilcoxon test', first_line: 2, last_line: 9, functions: ['wilcox.test'] },
        { decision: 'Wilcoxon test', first_line: 1, last_line: 1, functions: ['wilcox.test'] },
        { decision: '', first_line: 2, last_line: 2, functions: ['wilcox.test'] },
      ],
      lines,
    );
    expect(rows).toEqual([]);
    expect(dropped).toBe(3);
  });
});

describe('multipleTestingFlag', () => {
  it('flags a test repeated in an apply call with no correction', () => {
    const flag = multipleTestingFlag(
      split(
        'genera <- rownames(tse)\np <- sapply(genera, function(g) {\n  wilcox.test(x[g, ] ~ group)$p.value\n})',
      ),
      '',
    );
    expect(flag).toMatchObject({
      decision: 'No multiple-testing correction found',
      firstLine: 3,
      lastLine: 3,
      functions: ['wilcox.test'],
      source: 'flag',
    });
  });

  it('flags model fits in a loop body', () => {
    const code =
      'for (g in genera) {\n  fit <- lm(abundance[g, ] ~ age)\n  out[g] <- coef(summary(fit))[2, 4]\n}';
    expect(multipleTestingFlag(split(code), '')?.functions).toEqual(['lm']);
  });

  it('flags tests on two lines', () => {
    const code = 't.test(shannon ~ group, df)\nt.test(chao1 ~ group, df)';
    expect(multipleTestingFlag(split(code), '')).toMatchObject({ firstLine: 1, lastLine: 2 });
  });

  it('does not flag corrected or self-adjusting analyses', () => {
    const repeated = 'p <- sapply(genera, function(g) wilcox.test(x[g, ] ~ group)$p.value)';
    expect(multipleTestingFlag(split(`${repeated}\nq <- p.adjust(p, "BH")`), '')).toBeNull();
    expect(multipleTestingFlag(split(repeated), 'genus  p  padj')).toBeNull();
    expect(
      multipleTestingFlag(split(`res <- ancombc2(tse, fix_formula = "group")\n${repeated}`), ''),
    ).toBeNull();
  });

  it('does not flag one test, one model, or a loop without tests', () => {
    const single =
      'means <- df |> group_by(group) |> summarise(m = mean(x))\nwilcox.test(x ~ group, df)';
    expect(multipleTestingFlag(split(single), '')).toBeNull();
    expect(multipleTestingFlag(split('fit <- lm(y ~ x)\nanova(fit)'), '')).toBeNull();
    expect(multipleTestingFlag(split('for (i in 1:3) print(i)\nt.test(x)'), '')).toBeNull();
  });
});

describe('prompt and output', () => {
  it('numbers the code and leaves plots out of the output', () => {
    const output = outputText({ markdown: 'W = 3, p = 0.04\n\n![Plot Output](https://x/p.png)' });
    expect(output).toBe('W = 3, p = 0.04');
    const prompt = buildPrompt(['a <- 1', 'b <- 2'], output, true);
    expect(prompt.user).toContain('1| a <- 1\n2| b <- 2');
    expect(prompt.system).toContain('do not add a row for that');
  });
});

describe('createExplainer', () => {
  let mongo: MongoMemoryServer;
  const conversationId = 'convo1';
  const userId = 'user1';
  const code = [
    'tse <- transformAssay(tse, method = "clr", pseudocount = 1)',
    'p <- sapply(genera, function(g) wilcox.test(assay(tse, "clr")[g, ] ~ tse$group)$p.value)',
  ].join('\n');
  const bookRefs = {
    status: 'from_book',
    refs: [
      {
        function: 'transformAssay',
        book_short: 'OMA',
        chapter: 'Transformation',
        url: 'https://oma/transformation',
      },
    ],
    missing: [],
  };
  const answer = JSON.stringify({
    rows: [
      {
        decision: 'CLR transform with pseudocount 1',
        first_line: 1,
        last_line: 1,
        functions: ['transformAssay'],
        check: 'Pseudocount 1 added to all counts',
      },
      { decision: 'Made up', first_line: 7, last_line: 7, functions: ['vegdist'], check: '' },
    ],
  });

  let complete: jest.Mock<ReturnType<ExplainCompletion>, Parameters<ExplainCompletion>>;
  let spendTokens: jest.Mock;
  let findBalance: jest.Mock;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    await mongoose.connection.db?.dropDatabase();
    complete = jest.fn<ReturnType<ExplainCompletion>, Parameters<ExplainCompletion>>(async () => ({
      text: answer,
      model: 'claude-sonnet-5-5',
      inputTokens: 900,
      outputTokens: 300,
    }));
    spendTokens = jest.fn(async () => undefined);
    findBalance = jest.fn(async () => ({ tokenCredits: 1000 }));
  });

  function explainer(overrides: Partial<ExplainDependencies> = {}) {
    return createExplainer({
      models,
      complete,
      billing: { balance: { enabled: true }, transactions: { enabled: true } },
      findBalance,
      spendTokens,
      now: () => new Date('2026-12-01T12:00:00Z'),
      ...overrides,
    });
  }

  async function run(fields: Record<string, unknown> = {}) {
    const cellId = new Types.ObjectId();
    const revision = await models.NoteCellRevision.create({
      cellId,
      conversationId,
      user: userId,
      revision: 1,
      content: code,
    });
    const execution = await models.NoteCellExecution.create({
      cellId,
      revisionId: revision._id,
      conversationId,
      user: userId,
      status: 'completed',
      startedAt: new Date(),
      markdown: '```r\n[1] 0.01 0.20 0.03\n```',
      bookRefs,
      ...fields,
    });
    return { conversationId, userId, cellId: String(cellId), executionId: String(execution._id) };
  }

  it('checks the rows, adds the flag and the books, charges the user and stores the result', async () => {
    const input = await run();

    const explanation = await explainer().explainExecution(input);

    expect(explanation.dropped).toBe(1);
    expect(explanation.rows).toEqual([
      {
        decision: 'CLR transform with pseudocount 1',
        firstLine: 1,
        lastLine: 1,
        functions: ['transformAssay'],
        check: 'Pseudocount 1 added to all counts',
        books: [{ label: 'OMA › Transformation', url: 'https://oma/transformation' }],
        source: 'model',
      },
      expect.objectContaining({ source: 'flag', firstLine: 2, functions: ['wilcox.test'] }),
    ]);
    expect(complete.mock.calls[0][0].user).toContain('1| tse <- transformAssay');
    expect(spendTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        user: userId,
        conversationId,
        model: 'claude-sonnet-5-5',
        context: 'note_explain',
      }),
      { promptTokens: 900, completionTokens: 300 },
    );
    const stored = (await models.NoteCellExecution.findById(input.executionId).lean()) as Stored;
    expect(stored?.explanation?.rows).toHaveLength(2);

    const again = await explainer().explainExecution(input);
    expect(again.rows).toHaveLength(2);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('refuses a run without analysis, and a user without balance, before any call', async () => {
    await expect(explainer().explainExecution(await run({ bookRefs: null }))).rejects.toMatchObject(
      { code: 'not_explainable', status: 409 },
    );
    await expect(
      explainer().explainExecution(await run({ status: 'failed', error: 'boom' })),
    ).rejects.toMatchObject({ code: 'not_explainable' });

    findBalance.mockResolvedValue({ tokenCredits: 0 });
    await expect(explainer().explainExecution(await run())).rejects.toMatchObject({
      code: 'no_balance',
      status: 402,
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('skips the balance check when balances are off', async () => {
    findBalance.mockResolvedValue(null);
    const explanation = await explainer({
      billing: { balance: { enabled: false }, transactions: null },
    }).explainExecution(await run());
    expect(explanation.rows).toHaveLength(2);
  });

  it('reports a failed call as unavailable, without charging or storing', async () => {
    complete.mockRejectedValue(new Error('socket hang up'));
    const input = await run();

    const error = await explainer()
      .explainExecution(input)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ExplainError);
    expect(error).toMatchObject({ code: 'unavailable', status: 503 });
    expect((error as Error).message).not.toContain('socket');
    expect(spendTokens).not.toHaveBeenCalled();
    const stored = (await models.NoteCellExecution.findById(input.executionId).lean()) as Stored;
    expect(stored?.explanation).toBeNull();
  });

  it('charges for a call whose answer is not the requested JSON, and stores nothing', async () => {
    complete.mockResolvedValue({ text: 'Sorry', model: 'm', inputTokens: 10, outputTokens: 2 });
    const input = await run();

    await expect(explainer().explainExecution(input)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(spendTokens).toHaveBeenCalledTimes(1);
  });

  it('does not explain another user’s run', async () => {
    const input = await run();
    await expect(
      explainer().explainExecution({ ...input, userId: 'someone-else' }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
