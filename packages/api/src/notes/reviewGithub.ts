import { logger } from '@librechat/data-schemas';
import type { ReviewFile, SkippedFile } from './contracts';
import type { GitHubFetch } from './serviceTypes';
import type { ReviewLimits } from './mcp';
import { createProxyAwareFetch } from '~/pulls/transport';
import { errorMessage, NoteError } from './errors';
import { gitHubRateLimit } from '~/pulls/github';

/** The only hosts a review reads; nothing a person or a repository gives changes them. */
const API = 'https://api.github.com/repos';
const RAW = 'https://raw.githubusercontent.com';

const REQUEST_TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 120_000;
/** GitHub cuts a list of files at 7 MB. */
const TREE_BYTES = 10_000_000;
const COMMIT_BYTES = 1000;
const PARALLEL_FILES = 6;
/** A branch name may hold slashes, so an address like /tree/a/b/c can mean several branches. */
const MAX_REF_SEGMENTS = 4;
const MAX_PATHS = 100;
const MAX_PATH_CHARS = 1000;
const MAX_SKIPPED = 200;
/** A longer line is data or minified code, which nobody comments on. */
const MAX_LINE_CHARS = 5000;

const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** Control characters, line breaks and halves of a character. */
const UNSAFE_CHARS = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;

const ADDRESS_HELP =
  'Give the address of a public GitHub repository, such as https://github.com/owner/name, or owner/name.';

/** Languages by file extension, named as the code editor names them. */
const LANGUAGES = new Map([
  ['r', 'r'],
  ['rmd', 'markdown'],
  ['qmd', 'markdown'],
  ['rnw', 'latex'],
  ['py', 'python'],
  ['sh', 'shell'],
  ['jl', 'julia'],
  ['smk', 'python'],
  ['nf', 'groovy'],
]);

/** Folders of installed packages and other people's code. */
const SKIPPED_FOLDERS = new Set([
  'renv',
  'packrat',
  'node_modules',
  '.git',
  'vendor',
  'vendored',
  'third_party',
  'third-party',
  'site-packages',
  'venv',
  '.venv',
  '.snakemake',
]);

export interface RepositoryAddress {
  owner: string;
  name: string;
  /** What to try as the ref, with the file or folder the rest of the address then names. */
  candidates: { ref: string; path: string }[];
}

export interface RepositoryScripts {
  repository: string;
  url: string;
  ref: string;
  commit: string;
  files: ReviewFile[];
  skipped: SkippedFile[];
}

const refuse = (message: string, status = 400) => new NoteError(message, status);

/** Git's rules for the name of a branch or tag, which also keep it from changing the URL's path. */
function isRef(ref: string): boolean {
  return (
    ref.length <= 255 &&
    !/[\s~^:?*[\\]/.test(ref) &&
    !UNSAFE_CHARS.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('@{') &&
    !ref.startsWith('-') &&
    ref.split('/').every((part) => part !== '' && !part.startsWith('.'))
  );
}

function isPath(path: string): boolean {
  return (
    path.length <= MAX_PATH_CHARS &&
    !UNSAFE_CHARS.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

/** The parts of a GitHub address after the host; null when it is no address on GitHub. */
function addressParts(address: string): string[] | null {
  if (/^[^/\s:]+\/[^/\s:]+$/.test(address) && !/^(www\.)?github\.com\//i.test(address)) {
    return address.split('/');
  }
  try {
    const url = new URL(/^(www\.)?github\.com\//i.test(address) ? `https://${address}` : address);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      !['github.com', 'www.github.com'].includes(url.host) ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
}

/**
 * Reads the address of a repository, a branch, a folder or a file. A `ref` given beside it wins
 * over the one in the address.
 */
export function parseRepository(repository: unknown, ref?: unknown): RepositoryAddress {
  if (typeof repository !== 'string' || (ref != null && typeof ref !== 'string')) {
    throw refuse(ADDRESS_HELP);
  }
  const parts = repository.length <= 2000 ? addressParts(repository.trim()) : null;
  if (!parts || parts.length < 2) {
    throw refuse(ADDRESS_HELP);
  }
  const [owner, fullName, kind, ...rest] = parts;
  const name = fullName.replace(/\.git$/, '');
  if (!OWNER.test(owner) || !NAME.test(name) || name === '.' || name === '..') {
    throw refuse(ADDRESS_HELP);
  }
  if (kind && !['tree', 'blob', 'commit'].includes(kind)) {
    throw refuse('Give the address of a repository, or of a branch, folder or file in it.');
  }
  if (rest.some((part) => part.includes('/')) || (rest.length > 0 && !isPath(rest.join('/')))) {
    throw refuse(ADDRESS_HELP);
  }

  const wanted = ref?.trim() ?? '';
  let candidates: RepositoryAddress['candidates'];
  if (wanted) {
    const whole = rest.join('/');
    const inAddress = whole === wanted || whole.startsWith(`${wanted}/`);
    const path = inAddress ? whole.slice(wanted.length + 1) : rest.slice(1).join('/');
    candidates = [{ ref: wanted, path }];
  } else if (rest.length === 0) {
    candidates = [{ ref: 'HEAD', path: '' }];
  } else {
    const longest = Math.min(
      MAX_REF_SEGMENTS,
      Math.max(1, rest.length - (kind === 'blob' ? 1 : 0)),
    );
    candidates = Array.from({ length: longest }, (_, index) => ({
      ref: rest.slice(0, index + 1).join('/'),
      path: rest.slice(index + 1).join('/'),
    }));
  }
  if (!candidates.every((candidate) => isRef(candidate.ref))) {
    throw refuse('That is not the name of a branch, tag or commit.');
  }
  return { owner, name, candidates };
}

/** The files and folders to keep, relative to the repository; none means all scripts. */
export function parsePaths(paths: unknown): string[] {
  if (paths == null) {
    return [];
  }
  if (!Array.isArray(paths) || paths.length > MAX_PATHS) {
    throw refuse(`paths must be a list of at most ${MAX_PATHS} files or folders.`);
  }
  return paths.flatMap((value) => {
    if (typeof value !== 'string' || value.length > MAX_PATH_CHARS) {
      throw refuse('paths must be a list of files or folders.');
    }
    const path = value
      .trim()
      .replace(/^(\.?\/)+/, '')
      .replace(/\/+$/, '');
    if (path === '' || path === '.') {
      return [];
    }
    if (!isPath(path)) {
      throw refuse('paths must name files or folders inside the repository.');
    }
    return [path];
  });
}

/** The language of a script by its name; null for any other file. */
function scriptLanguage(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name === 'Snakefile') {
    return 'python';
  }
  const dot = name.lastIndexOf('.');
  return (dot >= 0 && LANGUAGES.get(name.slice(dot + 1).toLowerCase())) || null;
}

interface TreeFile {
  path: string;
  size: number;
}

/** The files of GitHub's list; links and submodules are none, and a strange name is left out. */
function treeFiles(tree: unknown): TreeFile[] {
  if (!Array.isArray(tree)) {
    throw refuse('GitHub sent a list of files that could not be read.', 502);
  }
  return (tree as ({ path?: unknown; type?: unknown; mode?: unknown; size?: unknown } | null)[])
    .filter((entry) => entry?.type === 'blob' && entry.mode !== '120000')
    .flatMap((entry) =>
      typeof entry?.path === 'string' && isPath(entry.path)
        ? [{ path: entry.path, size: typeof entry.size === 'number' ? entry.size : 0 }]
        : [],
    );
}

/** Which files of the repository to read, and which scripts are left out and why. */
function selectFiles(all: TreeFile[], paths: string[], limits: ReviewLimits) {
  const chosen: TreeFile[] = [];
  const skipped = new Map<string, string>();
  const inPath = (file: string, path: string) => file === path || file.startsWith(`${path}/`);
  for (const path of paths) {
    const inside = all.filter((file) => inPath(file.path, path));
    if (inside.length === 0) {
      skipped.set(path, 'not in the repository');
    } else if (!inside.some((file) => scriptLanguage(file.path) || /\.ipynb$/i.test(file.path))) {
      skipped.set(path, 'no script');
    }
  }
  let bytes = 0;
  for (const file of all) {
    const { path, size } = file;
    if (paths.length > 0 && !paths.some((kept) => inPath(path, kept))) {
      continue;
    }
    if (/\.ipynb$/i.test(path)) {
      skipped.set(path, 'notebooks (.ipynb) are not read');
      continue;
    }
    if (!scriptLanguage(path)) {
      continue;
    }
    const folders = path.split('/').slice(0, -1);
    const foreign = folders.findIndex((folder) => SKIPPED_FOLDERS.has(folder.toLowerCase()));
    if (foreign >= 0) {
      skipped.set(`${folders.slice(0, foreign + 1).join('/')}/`, 'installed or copied packages');
    } else if (/\.min\.[^./]+$/i.test(path)) {
      skipped.set(path, 'minified');
    } else if (size > limits.maxFileBytes) {
      skipped.set(path, `larger than ${limits.maxFileBytes} bytes`);
    } else if (chosen.length >= limits.maxFiles) {
      skipped.set(path, `a review holds at most ${limits.maxFiles} files`);
    } else if (bytes + size > limits.maxTotalBytes) {
      skipped.set(path, `a review holds at most ${limits.maxTotalBytes} bytes`);
    } else {
      bytes += size;
      chosen.push(file);
    }
  }
  return { chosen, skipped };
}

/** A body of at most `maxBytes`; null when it is longer, whatever its headers say. */
async function readBody(response: Response, maxBytes: number): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) {
    return Buffer.alloc(0);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return Buffer.concat(chunks);
    }
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

function decode(body: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('windows-1252').decode(body);
  }
}

/** The lines of a stored file; a line end at the end of the file starts no new one. */
export function fileLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** A file as a review stores it, or why it is left out. */
function readScript(path: string, body: Buffer): ReviewFile | string {
  if (body.includes(0)) {
    return 'not a text file';
  }
  const content = decode(body).replace(/\r\n?/g, '\n');
  if (!content.trim()) {
    return 'empty';
  }
  const lines = fileLines(content);
  if (lines.some((line) => line.length > MAX_LINE_CHARS)) {
    return `has a line longer than ${MAX_LINE_CHARS} characters`;
  }
  return { path, language: scriptLanguage(path) ?? 'plaintext', content, lines: lines.length };
}

function rateLimitError(waitMs?: number): NoteError {
  const minutes = waitMs == null ? null : Math.max(1, Math.ceil(waitMs / 60_000));
  const when =
    minutes == null
      ? 'later'
      : `in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} (${new Date(Date.now() + minutes * 60_000).toISOString().slice(11, 16)} UTC)`;
  return refuse(`GitHub takes no more requests from this server for now. Try again ${when}.`, 429);
}

/**
 * Reads the scripts of a public repository at one commit. Every request goes to a fixed host,
 * without credentials; a redirect is refused and a body is read up to a cap.
 */
export function createRepositoryReader(
  fetchGitHub: GitHubFetch = createProxyAwareFetch(),
): (input: {
  address: RepositoryAddress;
  paths: string[];
  limits: ReviewLimits;
  /** The reply's abort signal: Stop ends the reading. */
  signal?: AbortSignal;
}) => Promise<RepositoryScripts> {
  /** One request; the caller handles a refusal by its status. */
  async function get(url: string, accept: string, maxBytes: number, signal: AbortSignal) {
    const response = await fetchGitHub(url, {
      headers: { Accept: accept, 'User-Agent': 'code-review' },
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (response.ok) {
      return { status: response.status, body: await readBody(response, maxBytes) };
    }
    const limited = await gitHubRateLimit(response);
    await response.body?.cancel().catch(() => undefined);
    if (limited) {
      throw rateLimitError(limited.waitMs);
    }
    return { status: response.status, body: null };
  }

  function refusal(repository: string, status: number): NoteError {
    if (status >= 300 && status < 400) {
      return refuse(`${repository} has moved on GitHub. Give its new address.`);
    }
    if (status === 409) {
      return refuse(`${repository} is empty.`);
    }
    if ([401, 403, 404, 451].includes(status)) {
      return refuse(`${repository} was not found on GitHub, or it is private.`, 404);
    }
    return refuse(`GitHub answered with an error (HTTP ${status}). Try again later.`, 502);
  }

  async function findCommit(address: RepositoryAddress, signal: AbortSignal) {
    const repository = `${address.owner}/${address.name}`;
    let noSuchRef = false;
    for (const { ref, path } of address.candidates) {
      const { status, body } = await get(
        `${API}/${repository}/commits/${encodeURIComponent(ref)}`,
        'application/vnd.github.sha',
        COMMIT_BYTES,
        signal,
      );
      if (status === 422) {
        noSuchRef = true;
        continue;
      }
      if (status === 404) {
        continue;
      }
      if (status !== 200) {
        throw refusal(repository, status);
      }
      const commit = body?.toString('utf8').trim() ?? '';
      if (!COMMIT.test(commit)) {
        throw refuse('GitHub sent a commit that could not be read.', 502);
      }
      return { commit, ref, path };
    }
    throw noSuchRef
      ? refuse(`${repository} has no branch, tag or commit "${address.candidates[0].ref}".`, 404)
      : refusal(repository, 404);
  }

  async function listFiles(repository: string, commit: string, signal: AbortSignal) {
    const { status, body } = await get(
      `${API}/${repository}/git/trees/${commit}?recursive=1`,
      'application/vnd.github+json',
      TREE_BYTES,
      signal,
    );
    if (status !== 200) {
      throw refusal(repository, status);
    }
    if (!body) {
      throw refuse(`${repository} has too many files to list.`);
    }
    let list: { tree?: unknown; truncated?: unknown } | null;
    try {
      list = JSON.parse(body.toString('utf8'));
    } catch {
      throw refuse('GitHub sent a list of files that could not be read.', 502);
    }
    return { files: treeFiles(list?.tree), truncated: list?.truncated === true };
  }

  /** The chosen files in their order, each read or with the reason it was not. */
  async function readFiles(
    root: string,
    chosen: TreeFile[],
    maxBytes: number,
    signal: AbortSignal,
  ) {
    const read: (ReviewFile | string)[] = [];
    const failed = new AbortController();
    const either = AbortSignal.any([signal, failed.signal]);
    let next = 0;
    const work = async () => {
      while (next < chosen.length) {
        const index = next++;
        const { path } = chosen[index];
        const url = `${root}/${path.split('/').map(encodeURIComponent).join('/')}`;
        const { status, body } = await get(url, 'text/plain', maxBytes, either);
        if (status !== 200) {
          read[index] = `GitHub did not send it (HTTP ${status})`;
        } else {
          read[index] = body ? readScript(path, body) : `larger than ${maxBytes} bytes`;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(PARALLEL_FILES, chosen.length) }, work));
    } catch (error) {
      failed.abort();
      throw error;
    }
    return read;
  }

  return async function readRepository({ address, paths, limits, signal: stop }) {
    const total = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
    const signal = stop ? AbortSignal.any([stop, total]) : total;
    const repository = `${address.owner}/${address.name}`;
    try {
      const { commit, ref, path } = await findCommit(address, signal);
      const { files: all, truncated } = await listFiles(repository, commit, signal);
      const kept = paths.length === 0 && path ? [path] : paths;
      const { chosen, skipped } = selectFiles(all, kept, limits);
      const root = `${RAW}/${repository}/${commit}`;
      const read = await readFiles(root, chosen, limits.maxFileBytes, signal);

      const files: ReviewFile[] = [];
      let bytes = 0;
      read.forEach((file, index) => {
        if (typeof file === 'string') {
          skipped.set(chosen[index].path, file);
          return;
        }
        // Counted again as stored, since the sizes in the list are only what GitHub says.
        const size = Buffer.byteLength(file.content, 'utf8');
        if (bytes + size > limits.maxTotalBytes) {
          skipped.set(file.path, `a review holds at most ${limits.maxTotalBytes} bytes`);
          return;
        }
        bytes += size;
        files.push(file);
      });
      const left = [...skipped].map(([name, reason]) => ({ path: name, reason }));
      if (files.length === 0) {
        const why = left.slice(0, 20).map((file) => `${file.path}: ${file.reason}`);
        throw refuse([`No script to review was found in ${repository}.`, ...why].join('\n'), 404);
      }
      const listed = left.slice(0, MAX_SKIPPED);
      if (left.length > listed.length) {
        listed.push({ path: `${left.length - listed.length} more`, reason: 'left out' });
      }
      if (truncated) {
        listed.unshift({
          path: 'Some files',
          reason: 'GitHub lists only part of a repository this large',
        });
      }
      return {
        repository,
        url: `https://github.com/${repository}`,
        ref,
        commit,
        files,
        skipped: listed,
      };
    } catch (error) {
      if (stop?.aborted) {
        throw refuse('Stopped before the repository was read.');
      }
      if (error instanceof NoteError) {
        throw error;
      }
      logger.warn(`[NoteReviews] reading GitHub failed: ${errorMessage(error)}`);
      throw (error as Error)?.name === 'TimeoutError'
        ? refuse('GitHub did not answer in time. Try again later.', 504)
        : refuse('GitHub could not be reached. Try again later.', 502);
    }
  };
}
