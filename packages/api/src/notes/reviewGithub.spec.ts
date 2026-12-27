import type { GitHubFetch } from './serviceTypes';
import type { ReviewLimits } from './mcp';
import { createRepositoryReader, parsePaths, parseRepository } from './reviewGithub';

const COMMIT = 'a'.repeat(40);
const API = 'https://api.github.com/repos/lab/paper';
const RAW = `https://raw.githubusercontent.com/lab/paper/${COMMIT}`;
const limits: ReviewLimits = {
  enabled: true,
  maxFiles: 60,
  maxFileBytes: 1000,
  maxTotalBytes: 5000,
  maxComments: 200,
  answerChars: 60000,
};

interface Answer {
  status?: number;
  body?: string | Uint8Array | null;
  headers?: Record<string, string>;
}

const blob = (path: string, size = 10) => ({ path, type: 'blob', mode: '100644', size });
const tree = (entries: unknown[], truncated = false): Answer => ({
  body: JSON.stringify({ sha: COMMIT, tree: entries, truncated }),
});

/** GitHub with these answers by address; any other address is not found. */
function github(answers: Record<string, Answer>) {
  return jest.fn(async (url: string, _init?: RequestInit) => {
    const { status = 200, body = '', headers } = answers[url] ?? { status: 404 };
    return new Response(body as BodyInit | null, { status, headers });
  });
}

const repository = (
  files: Record<string, string | Uint8Array>,
  more: Record<string, Answer> = {},
) =>
  github({
    [`${API}/commits/HEAD`]: { body: COMMIT },
    [`${API}/git/trees/${COMMIT}?recursive=1`]: tree(Object.keys(files).map((path) => blob(path))),
    ...Object.fromEntries(
      Object.entries(files).map(([path, body]) => [
        `${RAW}/${path.split('/').map(encodeURIComponent).join('/')}`,
        { body },
      ]),
    ),
    ...more,
  });

const read = (
  fetchGitHub: GitHubFetch,
  {
    from = 'lab/paper',
    ref = '',
    paths = [] as string[],
    signal = undefined as AbortSignal | undefined,
  } = {},
  changed: Partial<ReviewLimits> = {},
) =>
  createRepositoryReader(fetchGitHub)({
    address: parseRepository(from, ref),
    paths,
    limits: { ...limits, ...changed },
    signal,
  });

describe('parseRepository', () => {
  const head = [{ ref: 'HEAD', path: '' }];

  it.each([
    'lab/paper',
    'lab/paper.git',
    ' https://github.com/lab/paper ',
    'https://github.com/lab/paper/',
    'https://github.com/lab/paper.git',
    'https://www.github.com/lab/paper?tab=readme#usage',
    'github.com/lab/paper',
  ])('reads %s', (address) => {
    expect(parseRepository(address)).toEqual({ owner: 'lab', name: 'paper', candidates: head });
  });

  it('reads a branch, folder and file, also for a branch with slashes in its name', () => {
    expect(parseRepository('https://github.com/lab/paper/tree/main').candidates).toEqual([
      { ref: 'main', path: '' },
    ]);
    expect(parseRepository('https://github.com/lab/paper/tree/fix/plots').candidates).toEqual([
      { ref: 'fix', path: 'plots' },
      { ref: 'fix/plots', path: '' },
    ]);
    expect(
      parseRepository('https://github.com/lab/paper/blob/main/my%20code.R').candidates,
    ).toEqual([{ ref: 'main', path: 'my code.R' }]);
  });

  it('prefers the ref given beside the address', () => {
    const address = 'https://github.com/lab/paper/tree/fix/plots/R';
    expect(parseRepository(address, 'fix/plots').candidates).toEqual([
      { ref: 'fix/plots', path: 'R' },
    ]);
    expect(parseRepository('lab/paper', 'v1.0').candidates).toEqual([{ ref: 'v1.0', path: '' }]);
  });

  it.each([
    undefined,
    { $ne: null },
    '',
    'paper',
    'https://github.com/lab',
    'https://gitlab.com/lab/paper',
    'https://github.com.evil.org/lab/paper',
    'https://github.com@evil.org/lab/paper',
    'https://user:secret@github.com/lab/paper',
    'https://github.com:8080/lab/paper',
    'file:///lab/paper',
    'git@github.com:lab/paper.git',
    '../paper',
    'lab/..',
    'lab/pa per',
    'https://github.com/lab/paper/pull/3',
    'https://github.com/lab/paper/blob/main/%2e%2e%2f%2e%2e%2fsecret',
  ])('refuses %p', (address) => {
    expect(() => parseRepository(address)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it.each(['../x', 'a..b', '-x', 'a b', 'x@{1}', '/main', 'main/', '.hidden', 'a\nb', '\ud800'])(
    'refuses the ref %p',
    (ref) => {
      expect(() => parseRepository('lab/paper', ref)).toThrow(
        expect.objectContaining({ status: 400 }),
      );
    },
  );
});

test('paths are relative to the repository and stay inside it', () => {
  expect(parsePaths(undefined)).toEqual([]);
  expect(parsePaths(['./R/', '/analysis/a.R', ' ', '.'])).toEqual(['R', 'analysis/a.R']);
  for (const paths of ['R', [1], [{ $gt: '' }], ['../x'], ['a/../../x'], Array(101).fill('R')]) {
    expect(() => parsePaths(paths)).toThrow(expect.objectContaining({ status: 400 }));
  }
});

describe('reading a repository', () => {
  it('stores the scripts of one commit, with the same line ends everywhere', async () => {
    const fetchGitHub = repository({
      'R/a b#.R': 'x <- 1\r\ny <- 2\r\n',
      Snakefile: 'rule all:\n',
      'README.md': 'text',
    });
    const scripts = await read(fetchGitHub);

    expect(scripts).toEqual({
      repository: 'lab/paper',
      url: 'https://github.com/lab/paper',
      ref: 'HEAD',
      commit: COMMIT,
      files: [
        { path: 'R/a b#.R', language: 'r', content: 'x <- 1\ny <- 2\n', lines: 2 },
        { path: 'Snakefile', language: 'python', content: 'rule all:\n', lines: 1 },
      ],
      skipped: [],
    });
    for (const [url, init] of fetchGitHub.mock.calls) {
      expect(['api.github.com', 'raw.githubusercontent.com']).toContain(new URL(url).host);
      expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' });
      expect(init?.headers).not.toHaveProperty('Authorization');
    }
  });

  it('leaves out packages, notebooks, minified, binary, empty and strange files', async () => {
    const files = {
      'a.R': 'x',
      'renv/library/b.R': 'x',
      'renv/activate.R': 'x',
      'nb.ipynb': '{}',
      'c.min.py': 'x',
      'd.R': new Uint8Array([120, 0, 120]),
      'e.R': ' \n',
      'f.R': 'x'.repeat(5001),
      '../g.R': 'x',
    };
    const { files: stored, skipped } = await read(
      repository(files),
      {},
      { maxFileBytes: 9000, maxTotalBytes: 90000 },
    );

    expect(stored.map((file) => file.path)).toEqual(['a.R']);
    expect(Object.fromEntries(skipped.map((file) => [file.path, file.reason]))).toEqual({
      'renv/': 'installed or copied packages',
      'nb.ipynb': 'notebooks (.ipynb) are not read',
      'c.min.py': 'minified',
      'd.R': 'not a text file',
      'e.R': 'empty',
      'f.R': 'has a line longer than 5000 characters',
    });
  });

  it('reads a file that is not UTF-8', async () => {
    const { files } = await read(repository({ 'a.R': new Uint8Array([35, 32, 0xe4]) }));
    expect(files[0].content).toBe('# ä');
  });

  it('keeps only the asked files and folders, and says what it did not find', async () => {
    const files = { 'R/a.R': 'x', 'Rest/b.R': 'x', 'c.R': 'x', 'data/d.csv': '1' };
    const { files: stored, skipped } = await read(repository(files), {
      paths: ['R', 'c.R', 'gone', 'data'],
    });
    expect(stored.map((file) => file.path)).toEqual(['R/a.R', 'c.R']);
    expect(skipped).toEqual([
      { path: 'gone', reason: 'not in the repository' },
      { path: 'data', reason: 'no script' },
    ]);
  });

  it('caps the files, their bytes and the total, whatever size GitHub says', async () => {
    const names = ['a.R', 'b.R', 'c.R', 'd.R'];
    const files = Object.fromEntries(names.map((name) => [name, `${name}\n`.repeat(20)]));
    const paths = (scripts: { files: { path: string }[] }) => scripts.files.map(({ path }) => path);

    expect(paths(await read(repository(files), {}, { maxFiles: 2 }))).toEqual(['a.R', 'b.R']);
    expect(paths(await read(repository(files), {}, { maxTotalBytes: 170 }))).toEqual([
      'a.R',
      'b.R',
    ]);
    const { files: small, skipped } = await read(
      repository({ ...files, 'b.R': 'x'.repeat(200) }),
      {},
      { maxFileBytes: 100 },
    );
    expect(small.map((file) => file.path)).toEqual(['a.R', 'c.R', 'd.R']);
    expect(skipped).toEqual([{ path: 'b.R', reason: 'larger than 100 bytes' }]);
  });

  it('says when GitHub lists only part of the files', async () => {
    const list = `${API}/git/trees/${COMMIT}?recursive=1`;
    const { skipped } = await read(
      repository({ 'a.R': 'x' }, { [list]: tree([blob('a.R')], true) }),
    );
    expect(skipped[0].reason).toBe('GitHub lists only part of a repository this large');
  });

  it('finds a branch with slashes in its name', async () => {
    const fetchGitHub = repository(
      { 'R/a.R': 'x', 'b.R': 'x' },
      {
        [`${API}/commits/fix`]: { status: 422 },
        [`${API}/commits/fix%2Fplots`]: { body: COMMIT },
      },
    );
    const scripts = await read(fetchGitHub, {
      from: 'https://github.com/lab/paper/tree/fix/plots/R',
    });
    expect(scripts.ref).toBe('fix/plots');
    expect(scripts.files.map((file) => file.path)).toEqual(['R/a.R']);
  });

  it.each([
    ['private or missing', { status: 404 }, 'was not found on GitHub, or it is private'],
    ['moved', { status: 301, headers: { location: 'https://evil.org' } }, 'has moved on GitHub'],
    ['empty', { status: 409 }, 'is empty'],
    ['without the ref', { status: 422 }, 'has no branch, tag or commit "HEAD"'],
    ['broken', { status: 500 }, 'GitHub answered with an error (HTTP 500)'],
    ['strange', { body: 'not a commit' }, 'could not be read'],
  ])('refuses a repository that is %s', async (_label, answer, message) => {
    const fetchGitHub = github({ [`${API}/commits/HEAD`]: answer });
    await expect(read(fetchGitHub)).rejects.toThrow(message);
    expect(fetchGitHub).toHaveBeenCalledTimes(1);
  });

  it('says when to try again after the request limit', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    const limited = {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset },
    };
    await expect(read(github({ [`${API}/commits/HEAD`]: limited }))).rejects.toThrow(
      /Try again in 10 minutes \(\d\d:\d\d UTC\)/,
    );
    await expect(
      read(repository({ 'a.R': 'x' }, { [`${RAW}/a.R`]: { status: 429 } })),
    ).rejects.toMatchObject({ status: 429 });
  });

  it('names why nothing was left to review', async () => {
    await expect(read(repository({ 'a.ipynb': '{}' }))).rejects.toThrow(
      'a.ipynb: notebooks (.ipynb) are not read',
    );
  });

  it('stops with the reply, and hides what a failed request says', async () => {
    const stop = new AbortController();
    const waiting = jest.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const reading = read(waiting, { signal: stop.signal });
    stop.abort();
    await expect(reading).rejects.toThrow('Stopped before the repository was read.');

    const failing = jest.fn(async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1');
    });
    await expect(read(failing)).rejects.toThrow('GitHub could not be reached. Try again later.');
  });
});
