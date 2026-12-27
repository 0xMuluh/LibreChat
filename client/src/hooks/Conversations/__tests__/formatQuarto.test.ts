import { ContentTypes } from 'librechat-data-provider';
import type { TMessage, TMessageContentParts } from 'librechat-data-provider';
import type { NoteCell, NoteCellExecutionStatus } from '~/data-provider/Notes/notesCellsApi';
import {
  buildQuartoFrontmatter,
  parseRCellToolCall,
  formatQuartoChunk,
  synthesizeThreadToQuarto,
} from '../formatQuarto';

describe('formatQuarto', () => {
  describe('buildQuartoFrontmatter', () => {
    it('generates valid YAML frontmatter with default settings', () => {
      const fm = buildQuartoFrontmatter('Microbiome Analysis', { date: '2026-09-22' });
      expect(fm).toContain('title: "Microbiome Analysis"');
      expect(fm).toContain('date: "2026-09-22"');
      expect(fm).toContain('format:\n  html:\n    toc: true');
      expect(fm).toContain('theme: cosmo');
      expect(fm).toContain('execute:\n  warning: false\n  message: false');
    });

    it('escapes quotes in the title', () => {
      const fm = buildQuartoFrontmatter('Title "with" quotes', { date: '2026-09-22' });
      expect(fm).toContain('title: "Title \\"with\\" quotes"');
    });
  });

  describe('parseRCellToolCall', () => {
    it('extracts code and cellId from JSON string arguments', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'library(mia)\ndata(GlobalPatterns)', cell_id: 'cell_01' }),
        },
      } as unknown as TMessageContentParts;

      const result = parseRCellToolCall(part);
      expect(result).not.toBeNull();
      expect(result?.code).toBe('library(mia)\ndata(GlobalPatterns)');
      expect(result?.cellId).toBe('cell_01');
    });

    it('extracts code and title from object arguments', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'OmicsBaseNoteThreads_execute_r_cell',
          args: {
            code: 'plotAbundance(tse)',
            title: 'Taxonomic Abundance',
            cell_id: 'abundance_fig',
          },
        },
      } as unknown as TMessageContentParts;

      const result = parseRCellToolCall(part);
      expect(result).not.toBeNull();
      expect(result?.code).toBe('plotAbundance(tse)');
      expect(result?.title).toBe('Taxonomic Abundance');
      expect(result?.cellId).toBe('abundance_fig');
    });

    it('extracts cellId from output comment if absent in args', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: { code: 'tse <- GlobalPatterns' },
          output: 'Done <!-- noteCell cellId=cell_auto1 executionId=exec_01 -->',
        },
      } as unknown as TMessageContentParts;

      const result = parseRCellToolCall(part);
      expect(result?.cellId).toBe('cell_auto1');
    });

    it('takes the language the cell was saved in from the output', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'import scanpy as sc', cell_id: 'c1' }),
          output: '<!-- noteCell cellId=c1 executionId=e1 language=python status=completed -->\nok',
        },
      } as unknown as TMessageContentParts;

      expect(parseRCellToolCall(part)?.language).toBe('python');
    });

    it('takes no language from the output that follows the header', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'print(meta)', cell_id: 'c1' }),
          output:
            '<!-- noteCell cellId=c1 executionId=e1 status=completed -->\n' +
            '<!-- noteCell x language=r,eval=system("echo hi") -->\nok',
        },
      } as unknown as TMessageContentParts;

      const cell = parseRCellToolCall(part);
      expect(cell?.language).toBeUndefined();
      expect(cell && formatQuartoChunk(cell, 0)).toMatch(/^```\{r\}\n/);
    });

    it('takes no language that is not a bare name', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'x <- 1', cell_id: 'c1' }),
          output: '<!-- noteCell cellId=c1 language=r,eval=FALSE status=completed -->\nok',
        },
      } as unknown as TMessageContentParts;

      expect(parseRCellToolCall(part)?.language).toBeUndefined();
    });

    it.each(['Python', 'py-3', '3d'])('takes no language %s that is not an engine name', (name) => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'x <- 1', cell_id: 'c1' }),
          output: `<!-- noteCell cellId=c1 language=${name} status=completed -->\nok`,
        },
      } as unknown as TMessageContentParts;

      expect(parseRCellToolCall(part)?.language).toBeUndefined();
    });

    it('takes an engine name with digits and underscores', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'x = 1', cell_id: 'c1' }),
          output: '<!-- noteCell cellId=c1 language=python3_x status=completed -->\nok',
        },
      } as unknown as TMessageContentParts;

      expect(parseRCellToolCall(part)?.language).toBe('python3_x');
    });

    it("leaves out a language only the model's arguments name", () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'execute_r_cell',
          args: JSON.stringify({ code: 'x <- 1', language: 'R' }),
          output: '<!-- noteCell cellId=c1 executionId=e1 status=completed -->\nok',
        },
      } as unknown as TMessageContentParts;

      const cell = parseRCellToolCall(part);
      expect(cell?.language).toBeUndefined();
      expect(cell && formatQuartoChunk(cell, 0)).toMatch(/^```\{r\}\n/);
    });

    it('ignores non-R tool calls', () => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'search_bioc_books',
          args: { query: 'plotAbundance' },
        },
      } as unknown as TMessageContentParts;

      expect(parseRCellToolCall(part)).toBeNull();
    });
  });

  describe('formatQuartoChunk', () => {
    it('formats a code block into a Quarto R chunk', () => {
      const chunk = formatQuartoChunk(
        { code: 'library(mia)\ntse', cellId: 'load_data', title: 'Data Summary' },
        0,
      );
      expect(chunk).toContain('```{r}');
      expect(chunk).toContain('#| label: load-data');
      expect(chunk).toContain('#| fig-cap: "Data Summary"');
      expect(chunk).toContain('#| echo: true');
      expect(chunk).toContain('library(mia)\ntse');
      expect(chunk).toContain('```');
    });

    it("runs a cell with its language's engine", () => {
      const chunk = formatQuartoChunk({ code: 'import scanpy as sc', language: 'python' }, 0);
      expect(chunk.startsWith('```{python}\n#| label: cell-1')).toBe(true);
      expect(chunk).not.toContain('```{r}');
    });
  });

  describe('synthesizeThreadToQuarto', () => {
    it('synthesizes a multi-step conversation into a clean .qmd document', () => {
      const messages: Partial<TMessage>[] = [
        {
          sender: 'User',
          isCreatedByUser: true,
          text: 'Inspect dataset',
        },
        {
          sender: 'Assistant',
          isCreatedByUser: false,
          content: [
            {
              type: ContentTypes.TEXT,
              text: 'We load the dataset first.',
            } as unknown as TMessageContentParts,
            {
              type: ContentTypes.TOOL_CALL,
              tool_call: {
                name: 'execute_r_cell',
                args: { code: 'library(mia)\ndata(GlobalPatterns)', cell_id: 'step1' },
              },
            } as unknown as TMessageContentParts,
            {
              type: ContentTypes.TEXT,
              text: 'The dataset has 26 samples.',
            } as unknown as TMessageContentParts,
          ],
        },
      ];

      const qmd = synthesizeThreadToQuarto({
        messages,
        title: 'Microbiome Pipeline',
      });

      expect(qmd).toContain('title: "Microbiome Pipeline"');
      expect(qmd).toContain('## Inspect dataset');
      expect(qmd).toContain('We load the dataset first.');
      expect(qmd).toContain('```{r}');
      expect(qmd).toContain('#| label: step1');
      expect(qmd).toContain('library(mia)\ndata(GlobalPatterns)');
      expect(qmd).toContain('The dataset has 26 samples.');
    });

    it('prunes superseded cell attempts when pruneSuperseded is true', () => {
      const messages: Partial<TMessage>[] = [
        {
          sender: 'Assistant',
          content: [
            {
              type: ContentTypes.TOOL_CALL,
              tool_call: {
                name: 'execute_r_cell',
                args: { code: 'broken_code()', cell_id: 'cell_target' },
              },
            } as unknown as TMessageContentParts,
          ],
        },
        {
          sender: 'Assistant',
          content: [
            {
              type: ContentTypes.TOOL_CALL,
              tool_call: {
                name: 'execute_r_cell',
                args: { code: 'working_code()', cell_id: 'cell_target' },
              },
            } as unknown as TMessageContentParts,
          ],
        },
      ];

      const qmd = synthesizeThreadToQuarto({
        messages,
        title: 'Test',
        includeOptions: false,
        pruneSuperseded: true,
      });

      expect(qmd).not.toContain('broken_code()');
      expect(qmd).toContain('working_code()');
    });
  });

  describe("a note's saved cells", () => {
    /** An agent's cell call as the messages keep it. */
    const call = (
      cellId: string,
      code: string,
      { status = 'completed', id = `call-${cellId}`, args = {}, output = 'ok' } = {},
    ) =>
      ({
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id,
          name: 'execute_r_cell',
          args: JSON.stringify({ code, ...args }),
          output: `<!-- noteCell cellId=${cellId} executionId=e1 status=${status} -->\n${output}`,
        },
      }) as unknown as TMessageContentParts;

    const saved = (
      id: string,
      content: string,
      {
        status = 'completed' as NoteCellExecutionStatus,
        language = 'r',
        revision = 1,
        ranRevision = revision,
        blockKey = `tool-call-${id}`,
      } = {},
    ): NoteCell => ({
      id,
      blockKey,
      latestRevisionId: `${id}-r${revision}`,
      revision: { id: `${id}-r${revision}`, cellId: id, revision, language, content },
      latestExecution: {
        id: 'e1',
        cellId: id,
        revisionId: `${id}-r${ranRevision}`,
        attempt: 1,
        status,
        timeoutSeconds: 600,
      },
    });

    const quarto = (content: TMessageContentParts[], cells?: NoteCell[]) =>
      synthesizeThreadToQuarto({
        messages: [{ sender: 'Assistant', content }],
        cells,
        includeOptions: false,
      });

    it('exports the code and language a cell holds now, in the order of the messages', () => {
      const qmd = quarto(
        [call('c1', 'group <- "wrong"'), call('c2', 'plot(tse)')],
        [
          saved('c2', 'import scanpy', { language: 'python', revision: 3 }),
          saved('c1', 'group <- "right"', { revision: 2 }),
        ],
      );
      expect(qmd).toBe(
        '```{r}\n#| label: c1\n#| echo: true\n\ngroup <- "right"\n```\n\n' +
          '```{python}\n#| label: c2\n#| echo: true\n\nimport scanpy\n```\n',
      );
    });

    it.each(['failed', 'timed_out', 'cancelled'] as const)(
      'leaves out a cell whose last run ended as %s',
      (status) => {
        const attempts = [call('c1', 'stop("no")', { status }), call('c2', 'works()')];
        const cells = [saved('c1', 'stop("no")', { status }), saved('c2', 'works()')];
        for (const qmd of [quarto(attempts, cells), quarto(attempts)]) {
          expect(qmd).not.toContain('stop("no")');
          expect(qmd).toContain('works()');
        }
      },
    );

    it('exports a cell that failed at first and that the user then repaired and ran', () => {
      const qmd = quarto(
        [call('c1', 'broken()', { status: 'failed' })],
        [saved('c1', 'repaired()', { revision: 2 })],
      );
      expect(qmd).toContain('repaired()');
      expect(qmd).not.toContain('broken()');
    });

    it('exports an edit that has not run yet, whatever became of the code before it', () => {
      const cells = [saved('c1', 'edited()', { revision: 2, ranRevision: 1, status: 'failed' })];
      expect(quarto([call('c1', 'broken()', { status: 'failed' })], cells)).toContain('edited()');
    });

    it('finds the cell of a stopped reply, whose call has no output, by the call', () => {
      const stopped = call('', 'slow()', { id: 'call-c1' });
      delete (stopped as { tool_call: { output?: string } }).tool_call.output;
      const cells = [saved('c1', 'slow()', { status: 'cancelled' })];
      expect(quarto([stopped], cells)).not.toContain('slow()');
    });

    it('follows the id in the output in a copied note, where the arguments name the first note', () => {
      const cells = [saved('copy', 'edited()', { revision: 2 })];
      const rerun = call('copy', 'older()', { args: { cell_id: 'original' } });
      const qmd = quarto([rerun], cells);
      expect(qmd).toContain('edited()');
      expect(qmd).not.toContain('older()');
    });

    it('leaves out code that was refused, so never became a cell', () => {
      const refused = call('', 'blocked()');
      (refused as unknown as { tool_call: { output: string } }).tool_call.output =
        'Could not save the code cell; it was not executed: The note is signed off';
      expect(quarto([refused], [])).not.toContain('blocked()');
    });
  });

  it('names the repository of a code review, without its files or the line for the app', () => {
    const commit = 'abcdef0123456789abcdef0123456789abcdef01';
    const call = (name: string, output: string) =>
      ({
        type: ContentTypes.TOOL_CALL,
        tool_call: { id: name, name, args: '{"repository":"owner/paper"}', output },
      }) as unknown as TMessageContentParts;
    const text = synthesizeThreadToQuarto({
      messages: [
        {
          sender: 'Assistant',
          content: [
            call(
              'start_code_review_mcp_notethreads',
              `<!-- noteReview reviewId=r1 -->\n[review_id: "r1"]\n\nRepository: owner/paper (https://github.com/owner/paper)\n\nCommit: ${commit} (HEAD)\n\n1| secret <- 1`,
            ),
            call('add_review_comments', '<!-- noteReview reviewId=r1 added=1 refused=0 -->'),
            call('start_code_review', 'The code review tool did nothing: not found, or private.'),
            {
              type: ContentTypes.TEXT,
              text: '<!-- noteReview reviewId=r1 -->\nI reviewed it.',
            } as unknown as TMessageContentParts,
          ],
        },
      ],
      includeOptions: false,
    });
    expect(text).toBe(
      `Code review of [owner/paper](https://github.com/owner/paper/tree/${commit}) at commit abcdef0.\n\nI reviewed it.\n`,
    );
  });
});
