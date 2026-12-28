import type { NoteReview, ReviewComment } from '~/data-provider/Notes/reviewsApi';
import {
  fileUrl,
  progress,
  safeLink,
  commentsAt,
  languagesOf,
  repositoryOf,
  reviewMarkdown,
  isReviewToolCall,
  parseReviewHeader,
  withoutReviewHeader,
} from '../Review/text';

const en: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
const localize = (key: string, values?: Record<string, string | number>) =>
  (en[key] ?? key).replace(/{{(\w+)}}/g, (_, name) => String(values?.[name] ?? ''));

const commit = 'abcdef0123456789abcdef0123456789abcdef01';
const review: NoteReview = {
  id: 'r1',
  repository: 'owner/paper',
  url: 'https://github.com/owner/paper',
  ref: 'HEAD',
  commit,
  files: [
    { path: 'R/01 taxa.R', language: 'r', content: 'a <- 1\nb <- 2\nc <- 3', lines: 3 },
    { path: 'plot.py', language: 'python', content: 'x = 1', lines: 1 },
  ],
  skipped: [],
};

const comment = (change: Partial<ReviewComment>): ReviewComment => ({
  id: 'c1',
  reviewId: 'r1',
  author: 'agent',
  type: 'fix',
  path: 'R/01 taxa.R',
  fromLine: 1,
  toLine: 2,
  quote: 'a <- 1',
  title: 'Wrong value',
  why: 'It is used later.',
  replacement: null,
  link: null,
  linkTitle: null,
  mark: null,
  removed: false,
  ...change,
});

describe('the header of a review tool output', () => {
  it('names the review and what was added, on the first line only', () => {
    expect(parseReviewHeader('<!-- noteReview reviewId=abc123 -->\n[review_id: "abc123"]')).toEqual(
      {
        reviewId: 'abc123',
        added: 0,
      },
    );
    expect(parseReviewHeader('<!-- noteReview reviewId=abc123 added=4 refused=1 -->')).toEqual({
      reviewId: 'abc123',
      added: 4,
    });
    expect(parseReviewHeader('code\n<!-- noteReview reviewId=abc123 -->')).toBeNull();
    expect(parseReviewHeader(undefined)).toBeNull();
  });

  it('is taken out of text', () => {
    expect(withoutReviewHeader('<!-- noteReview reviewId=a added=1 refused=0 -->\nDone')).toBe(
      'Done',
    );
  });
});

describe('tool calls', () => {
  it('knows the calls drawn as a card, with their server suffix', () => {
    expect(isReviewToolCall('start_code_review_mcp_notethreads')).toBe(true);
    expect(isReviewToolCall('add_review_comments')).toBe(true);
    expect(isReviewToolCall('read_review_file_mcp_notethreads')).toBe(false);
    expect(isReviewToolCall(undefined)).toBe(false);
  });

  it.each([
    ['owner/paper'],
    ['https://github.com/owner/paper'],
    ['https://github.com/owner/paper.git'],
    ['https://github.com/owner/paper/tree/main/R'],
    ['github.com/owner/paper/blob/main/a.R#L3'],
  ])('reads the repository from %s', (repository) => {
    expect(repositoryOf({ repository })).toBe('owner/paper');
    expect(repositoryOf(JSON.stringify({ repository }))).toBe('owner/paper');
  });

  it('has no repository before its name has arrived', () => {
    expect(repositoryOf('{"repository": "https://github.com/own')).toBeNull();
    expect(repositoryOf(undefined)).toBeNull();
  });
});

describe('addresses', () => {
  it('links to the lines at the reviewed commit', () => {
    const base = `https://github.com/owner/paper/blob/${commit}/R/01%20taxa.R`;
    expect(fileUrl(review, 'R/01 taxa.R')).toBe(base);
    expect(fileUrl(review, 'R/01 taxa.R', 2, 2)).toBe(`${base}#L2`);
    expect(fileUrl(review, 'R/01 taxa.R', 2, 9)).toBe(`${base}#L2-L9`);
  });

  it('asks for the plain view of a file GitHub shows as a page, when lines are given', () => {
    const base = `https://github.com/owner/paper/blob/${commit}/analysis`;
    expect(fileUrl(review, 'analysis.Rmd', 120, 124)).toBe(`${base}.Rmd?plain=1#L120-L124`);
    expect(fileUrl(review, 'analysis.qmd', 3)).toBe(`${base}.qmd?plain=1#L3`);
    expect(fileUrl(review, 'analysis.Rmd')).toBe(`${base}.Rmd`);
  });

  it('keeps https addresses only', () => {
    expect(safeLink('https://microbiome.github.io/OMA/a_(b)')).toBe(
      'https://microbiome.github.io/OMA/a_%28b%29',
    );
    expect(safeLink('http://example.org')).toBeNull();
    expect(safeLink('javascript:alert(1)')).toBeNull();
    expect(safeLink('/local')).toBeNull();
    expect(safeLink(null)).toBeNull();
  });
});

describe('comments', () => {
  it('are placed by file in the order of their lines', () => {
    const comments = [
      comment({ id: 'late', fromLine: 3, toLine: 3 }),
      comment({ id: 'early' }),
      comment({ id: 'whole', path: null, fromLine: null, toLine: null }),
      comment({ id: 'lost', path: 'gone.R' }),
    ];
    const ids = (place: string | null) =>
      commentsAt(comments, review.files, place).map(({ id }) => id);
    expect(ids('R/01 taxa.R')).toEqual(['early', 'late']);
    expect(ids('plot.py')).toEqual([]);
    expect(ids(null)).toEqual(['whole', 'lost']);
  });

  it('are counted without the removed ones', () => {
    expect(
      progress([
        comment({ mark: 'right' }),
        comment({}),
        comment({ mark: 'wrong', removed: true }),
      ]),
    ).toEqual({ total: 2, marked: 1 });
  });

  it('know the language of a script by its name', () => {
    expect(languagesOf('workflow/Snakefile')[0]).toBe('python');
    expect(languagesOf('paper.qmd')).toEqual(['markdown', 'r']);
    expect(languagesOf('notes.xyz')).toEqual(['plaintext', '']);
  });
});

describe('reviewMarkdown', () => {
  it('groups the comments by file, with links to their lines', () => {
    const text = reviewMarkdown(
      review,
      [
        comment({ id: 'w', type: 'gap', path: null, fromLine: null, toLine: null, title: 'All' }),
        comment({
          type: 'mia',
          mark: 'wrong',
          replacement: 'a <- b\n',
          link: 'https://example.org/a',
          linkTitle: 'OMA',
        }),
        comment({ id: 'b', type: 'bioc', fromLine: 3, toLine: 3, title: 'By hand' }),
      ],
      localize,
    );
    expect(text).toBe(
      [
        '# Code review of owner/paper',
        `Commit [abcdef0](https://github.com/owner/paper/tree/${commit})`,
        '## `R/01 taxa.R`',
        '### Wrong value',
        `**Better with mia** · [Lines 1–2](https://github.com/owner/paper/blob/${commit}/R/01%20taxa.R#L1-L2)`,
        'It is used later.',
        'Suggested:',
        '```r\na <- b\n```',
        '[OMA](https://example.org/a)',
        '### By hand',
        `**Better with Bioconductor** · [Line 3](https://github.com/owner/paper/blob/${commit}/R/01%20taxa.R#L3)`,
        'It is used later.',
        '## Whole repository',
        '### All',
        '**Not in the packages yet**',
        'It is used later.',
      ].join('\n\n') + '\n',
    );
  });

  it('leaves out removed comments, marks, HTML and addresses that are not https', () => {
    const text = reviewMarkdown(
      review,
      [
        comment({ id: 'gone', title: 'Taken back', removed: true }),
        comment({
          mark: 'not_worth_saying',
          why: 'See <img src=x> and `<b>` <!-- noteReview reviewId=r1 -->',
          link: 'http://example.org',
          replacement: 'cat("```")',
        }),
      ],
      localize,
    );
    expect(text).not.toContain('Taken back');
    expect(text).not.toContain('Not worth saying');
    expect(text).not.toContain('<img');
    expect(text).not.toContain('<!--');
    expect(text).not.toContain('http://');
    expect(text).toContain('`<b>`');
    expect(text).toContain('````r\ncat("```")\n````');
  });

  it.each([
    ['across a blank line', 'Use the ` sign.\n\n<img src="x">\n\nThen ` again.'],
    ['across a list', '- Use `\n- <img src="x"> and `'],
    ['after a span over two lines', 'Use `a\nb` <img src="x"> `c`'],
    ['in a tag', '<a title="`"> `<img src="x">`'],
    ['of a table', '| a | b |\n| - | - |\n| ` | <img src="x"> ` |'],
    ['of a fence that is open', '~~~\na\n~~~~ b\n~~~\n<img src="x">\n\n~~~'],
  ])('does not take backticks for code %s', (_where, why) => {
    expect(reviewMarkdown(review, [comment({ why })], localize)).not.toContain('<img');
  });

  it('leaves out images, and keeps what code says', () => {
    const why = 'See ![](https://x.example/q.png) and `![a]`\n\n```r\nx <- "<b>"\n\n![c]\n```';
    const text = reviewMarkdown(review, [comment({ why })], localize);
    expect(text).toContain('See !\\[](https://x.example/q.png) and `![a]`');
    expect(text).toContain('x <- "<b>"\n\n![c]');
  });
});
