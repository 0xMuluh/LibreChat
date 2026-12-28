import React from 'react';
import copy from 'copy-to-clipboard';
import { Provider, createStore } from 'jotai';
import { ToastContext } from '@librechat/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReviewComment, ReviewData } from '~/data-provider/Notes/reviewsApi';
import { reviewsApi } from '~/data-provider/Notes/reviewsApi';
import Panel from '../Review/Panel';

type Handler = (event: unknown) => void;
type Zone = { afterLineNumber: number; heightInPx: number };
type Decoration = { range: { startLineNumber: number; endLineNumber: number } };

const mockZones = new Map<string, Zone>();
let mockDecorations: Decoration[] = [];
let mockSelect: Handler = () => undefined;

/** Monaco as far as the panel uses it: 18 pixels a line and no layout of its own. */
const mockEditor = {
  layout: () => undefined,
  getContentHeight: () => 180,
  getTopForLineNumber: (line: number) => (line - 1) * 18,
  getBottomForLineNumber: (line: number) => line * 18,
  onDidLayoutChange: () => ({ dispose: () => undefined }),
  onDidContentSizeChange: () => ({ dispose: () => undefined }),
  onDidChangeCursorPosition: () => ({ dispose: () => undefined }),
  onDidChangeCursorSelection: (handler: Handler) => {
    mockSelect = handler;
    return { dispose: () => undefined };
  },
  createDecorationsCollection: (decorations: Decoration[]) => {
    mockDecorations = decorations;
    return { clear: () => undefined };
  },
  changeViewZones: (change: (zones: unknown) => void) =>
    change({
      addZone: (zone: Zone) => {
        const id = `zone-${zone.afterLineNumber}`;
        mockZones.set(id, zone);
        return id;
      },
      removeZone: (id: string) => mockZones.delete(id),
      layoutZone: () => undefined,
    }),
};
let mockLoad: () => Promise<unknown>;
let mockShare = {};

jest.mock('@monaco-editor/react', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return {
    __esModule: true,
    loader: { init: () => mockLoad() },
    default: function Editor({
      value,
      onMount,
      options,
    }: {
      value: string;
      onMount: (editor: unknown) => void;
      options: { ariaLabel: string };
    }) {
      useEffect(() => {
        void mockLoad().then(
          () => onMount(mockEditor),
          () => undefined,
        );
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return <textarea readOnly aria-label={options.ariaLabel} value={value} />;
    },
  };
});
jest.mock('copy-to-clipboard', () => ({ __esModule: true, default: jest.fn() }));

const mockLocalize = (key: string, values?: Record<string, unknown>) => {
  const en: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
  return (en[key] ?? en[`${key}_${values?.count === 1 ? 'one' : 'other'}`] ?? key).replace(
    /{{(\w+)}}/g,
    (_, name) => String(values?.[name] ?? ''),
  );
};
jest.mock('~/hooks', () => ({ useLocalize: () => mockLocalize }));
jest.mock('~/hooks/useLocalize', () => ({ __esModule: true, default: () => mockLocalize }));
jest.mock('~/Providers', () => ({ useShareContext: () => mockShare }));

const comment = (change: Partial<ReviewComment>): ReviewComment => ({
  id: 'c1',
  reviewId: 'r1',
  author: 'agent',
  type: 'fix',
  path: 'taxa.R',
  fromLine: 2,
  toLine: 3,
  quote: 'b <- 2',
  title: 'Zeros in the table',
  why: 'Keep the `real` values. <img src="x"> [book](https://example.org) [bad](javascript:x)',
  replacement: 'b <- 20',
  link: 'https://example.org/oma',
  linkTitle: 'OMA',
  mark: null,
  removed: false,
  edited: false,
  ...change,
});

let data: ReviewData;
const showToast = jest.fn();
/** The short list of reviews, saying that this one has `count` comments. */
const listed = (count: number) => ({
  reviews: [{ id: 'r1', repository: 'owner/paper', commit: 'abc', counts: { comments: count } }],
});

function renderPanel(live = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const store = createStore();
  const onClose = jest.fn();
  const tree = (isLive: boolean) => (
    <QueryClientProvider client={client}>
      <Provider store={store}>
        <ToastContext.Provider value={{ showToast }}>
          <Panel conversationId="note-1" reviewId="r1" live={isLive} onClose={onClose} />
        </ToastContext.Provider>
      </Provider>
    </QueryClientProvider>
  );
  const view = render(tree(live));
  return {
    client,
    onClose,
    unmount: view.unmount,
    setLive: (isLive: boolean) => view.rerender(tree(isLive)),
  };
}

const card = (title: string) =>
  screen.findByRole('article', { name: (name) => name.includes(title) });
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const select = (from: number, to: number) =>
  act(() =>
    mockSelect({
      selection: { startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 2 },
    }),
  );
const pressed = () =>
  screen
    .getAllByRole('button')
    .filter((button) => button.getAttribute('aria-pressed') === 'true')
    .map((button) => button.textContent);

describe('the code review panel', () => {
  beforeEach(() => {
    mockShare = {};
    mockLoad = () => Promise.resolve();
    mockZones.clear();
    mockDecorations = [];
    data = {
      review: {
        id: 'r1',
        repository: 'owner/paper',
        url: 'https://github.com/owner/paper',
        ref: 'HEAD',
        commit: 'abcdef0123456789abcdef0123456789abcdef01',
        files: [
          { path: 'empty.R', language: 'r', content: 'x', lines: 1 },
          { path: 'taxa.R', language: 'r', content: 'a <- 1\nb <- 2\nc <- 3\nd <- 4', lines: 4 },
        ],
        skipped: [],
      },
      comments: [
        comment({}),
        comment({
          id: 'c2',
          type: 'gap',
          path: null,
          fromLine: null,
          toLine: null,
          title: 'No version file',
          replacement: null,
          link: null,
        }),
      ],
    };
    jest.spyOn(reviewsApi, 'get').mockImplementation(() => Promise.resolve(data));
    jest.spyOn(reviewsApi, 'list').mockImplementation(() => Promise.resolve(listed(2)));
    jest
      .spyOn(reviewsApi, 'changeComment')
      .mockImplementation((_note, _review, id, change) =>
        Promise.resolve({ ...data.comments.find((one) => one.id === id)!, ...change }),
      );
  });

  it('opens at the first commented script and puts the comment under its last line', async () => {
    renderPanel();
    const article = await card('Zeros in the table');
    expect(screen.getByLabelText('taxa.R, read-only code')).toHaveValue(
      data.review.files[1].content,
    );
    expect(within(article).getByText('Fix')).toBeInTheDocument();
    expect(within(article).getByText('Lines 2–3')).toBeInTheDocument();
    expect(within(article).getByText('b <- 20')).toBeInTheDocument();
    // The lines themselves are highlighted above it.
    expect(within(article).queryByText(/b <- 2\b(?!0)/)).not.toBeInTheDocument();
    expect(article.closest('[data-line]')).toHaveStyle({ top: '54px' });
    expect([...mockZones.values()]).toEqual([expect.objectContaining({ afterLineNumber: 3 })]);
    expect(mockDecorations[0].range).toMatchObject({ startLineNumber: 2, endLineNumber: 3 });
  });

  it('opens a script at its first comment', async () => {
    const content = Array.from({ length: 60 }, (_, line) => `x${line}`).join('\n');
    data.review.files[1] = { ...data.review.files[1], content, lines: 60 };
    data.comments = [
      comment({ id: 'c3', fromLine: 50, toLine: 50, title: 'Later' }),
      comment({ fromLine: 40, toLine: 41 }),
      comment({ id: 'c4', fromLine: 5, toLine: 5, title: 'Gone', removed: true }),
    ];
    renderPanel();
    const article = await card('Zeros in the table');
    const scroller = article.closest('.overflow-y-auto');
    await waitFor(() => expect(scroller?.scrollTop).toBe(37 * 18));
  });

  it('shows a comment without HTML and links to https addresses only', async () => {
    renderPanel();
    const article = await card('Zeros in the table');
    expect(article.querySelector('img')).toBeNull();
    const links = within(article).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.org/',
      'https://example.org/oma',
    ]);
    links.forEach((link) => expect(link).toHaveAttribute('rel', 'noopener noreferrer'));
    expect(article).toHaveTextContent('bad');
  });

  it('shows code in the title of a comment as code', async () => {
    data.comments = [comment({ title: 'Draw it with `plotForest()`' })];
    renderPanel();
    const shown = await card('Draw it with plotForest()');
    expect(within(shown).getByText('plotForest()').tagName).toBe('CODE');
  });

  it('marks a comment, and takes the mark back when pressed again', async () => {
    renderPanel();
    const article = await card('Zeros in the table');
    expect(screen.getByText('0 of 2 comments marked')).toBeInTheDocument();
    fireEvent.click(within(article).getByRole('button', { name: 'Right' }));
    await waitFor(() =>
      expect(within(article).getByRole('button', { name: 'Right' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(reviewsApi.changeComment).toHaveBeenCalledWith('note-1', 'r1', 'c1', { mark: 'right' });
    expect(screen.getByText('1 of 2 comments marked')).toBeInTheDocument();

    fireEvent.click(within(article).getByRole('button', { name: 'Right' }));
    await waitFor(() =>
      expect(reviewsApi.changeComment).toHaveBeenLastCalledWith('note-1', 'r1', 'c1', {
        mark: null,
      }),
    );
  });

  it('takes a mark back when it could not be saved', async () => {
    jest.spyOn(reviewsApi, 'changeComment').mockRejectedValue(new Error('offline'));
    renderPanel();
    const article = await card('Zeros in the table');
    fireEvent.click(within(article).getByRole('button', { name: 'Wrong' }));
    await waitFor(() => expect(reviewsApi.changeComment).toHaveBeenCalled());
    await waitFor(() =>
      expect(within(article).getByRole('button', { name: 'Wrong' })).toHaveAttribute(
        'aria-pressed',
        'false',
      ),
    );
  });

  it('says that a mark was not saved also when the comment is no longer shown', async () => {
    let fail: (error: Error) => void = () => undefined;
    jest.spyOn(reviewsApi, 'changeComment').mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const { unmount } = renderPanel();
    await card('Zeros in the table');
    press('Right');
    await waitFor(() => expect(reviewsApi.changeComment).toHaveBeenCalled());
    unmount();
    fail(new Error('offline'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        status: 'error',
        message: 'The comment could not be saved. Try again.',
      }),
    );
  });

  it('sends the marks of a comment one after another, and takes back what was not saved', async () => {
    const answers: Array<(error: Error) => void> = [];
    jest
      .spyOn(reviewsApi, 'changeComment')
      .mockImplementation(() => new Promise((_resolve, reject) => answers.push(reject)));
    renderPanel();
    await card('Zeros in the table');
    press('Right');
    press('Wrong');
    await waitFor(() => expect(pressed()).toEqual(['Wrong']));
    expect(answers).toHaveLength(1);
    // The review cannot be read again either.
    jest.spyOn(reviewsApi, 'get').mockRejectedValue(new Error('offline'));
    answers[0](new Error('offline'));
    await waitFor(() => expect(answers).toHaveLength(2));
    expect(pressed()).toEqual(['Wrong']);
    answers[1](new Error('offline'));
    await waitFor(() => expect(pressed()).toEqual([]));
  });

  it('reads the review again when a mark stopped a read', async () => {
    const { client } = renderPanel();
    await card('Zeros in the table');
    const late = comment({ id: 'c4', fromLine: 4, toLine: 4, title: 'Late' });
    jest.spyOn(reviewsApi, 'get').mockReturnValueOnce(new Promise(() => undefined));
    act(() => void client.invalidateQueries(['noteReview']));
    data = { ...data, comments: [comment({ mark: 'right' }), late] };
    press('Right');
    expect(await card('Late')).toBeInTheDocument();
  });

  it('removes a comment and puts it back, keeping the focus', async () => {
    renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: 'Remove comment: Zeros in the table' }));
    const undo = await screen.findByRole('button', {
      name: 'Undo: put back the comment Zeros in the table',
    });
    expect(undo).toHaveFocus();
    expect(screen.getByText('0 of 1 comments marked')).toBeInTheDocument();
    fireEvent.click(undo);
    await card('Zeros in the table');
    expect(reviewsApi.changeComment).toHaveBeenLastCalledWith('note-1', 'r1', 'c1', {
      removed: false,
    });
  });

  it('sends only what was changed, and keeps the draft when saving fails', async () => {
    renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: 'Edit comment: Zeros in the table' }));
    jest.spyOn(reviewsApi, 'changeComment').mockRejectedValueOnce(new Error('offline'));
    type('Title', 'Zeros');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved');
    expect(screen.getByLabelText('Title')).toHaveValue('Zeros');
    expect(reviewsApi.changeComment).toHaveBeenCalledWith('note-1', 'r1', 'c1', { title: 'Zeros' });
  });

  it('shows why the server refused a comment', async () => {
    renderPanel();
    await card('Zeros in the table');
    press('Edit comment: Zeros in the table');
    const refused = { status: 400, response: { data: { error: 'A review holds at most 200.' } } };
    jest.spyOn(reviewsApi, 'changeComment').mockRejectedValueOnce(refused);
    type('Title', 'Zeros');
    press('Save');
    expect(await screen.findByRole('alert')).toHaveTextContent('A review holds at most 200.');
  });

  it('keeps the focus on a comment that is moved to another line', async () => {
    renderPanel();
    await card('Zeros in the table');
    press('Edit comment: Zeros in the table');
    expect(screen.getByLabelText('Title')).toHaveFocus();
    type('Last line', '4');
    press('Save');
    const article = await card('Zeros in the table');
    expect(article.closest('[data-line]')).toHaveAttribute('data-line', '4');
    expect(
      within(article).getByRole('button', { name: 'Edit comment: Zeros in the table' }),
    ).toHaveFocus();
  });

  it('knows that a comment is being saved after another file was looked at', async () => {
    const add = jest.spyOn(reviewsApi, 'addComment').mockReturnValue(new Promise(() => undefined));
    renderPanel();
    await card('Zeros in the table');
    select(1, 1);
    press('Add comment: Line 1');
    type('Title', 'Mine');
    type('Why', 'Because');
    press('Save');
    const files = screen.getByRole('combobox', { name: 'Files' });
    fireEvent.change(files, { target: { value: 'empty.R' } });
    fireEvent.change(files, { target: { value: 'taxa.R' } });
    expect(await screen.findByLabelText('Title')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
  });

  it('keeps the lines of a comment already begun, and goes to it', async () => {
    renderPanel();
    await card('Zeros in the table');
    select(1, 1);
    press('Add comment: Line 1');
    select(2, 2);
    press('Add comment: Line 2');
    expect(screen.getByLabelText('First line')).toHaveValue('2');
    type('Why', 'Half written');
    select(4, 4);
    press('Add comment');
    expect(screen.getByLabelText('First line')).toHaveValue('2');
    expect(screen.getByLabelText('Title')).toHaveFocus();
  });

  it('leaves the search to the browser', async () => {
    renderPanel();
    await card('Zeros in the table');
    const code = screen.getByLabelText('taxa.R, read-only code');
    const monaco = jest.fn();
    code.addEventListener('keydown', monaco);
    expect(fireEvent.keyDown(code, { key: 'f', ctrlKey: true })).toBe(true);
    expect(monaco).not.toHaveBeenCalled();
    fireEvent.keyDown(code, { key: 'ArrowDown' });
    expect(monaco).toHaveBeenCalled();
  });

  it('keeps what is being written while another file is looked at', async () => {
    renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: 'Edit comment: Zeros in the table' }));
    type('Why', 'Half written');
    const files = screen.getByRole('combobox', { name: 'Files' });
    fireEvent.change(files, { target: { value: 'empty.R' } });
    expect(await screen.findByLabelText('empty.R, read-only code')).toBeInTheDocument();
    fireEvent.change(files, { target: { value: 'taxa.R' } });
    expect(await screen.findByLabelText('Why')).toHaveValue('Half written');
    // Nobody asked for the form this time.
    expect(screen.getByLabelText('Title')).not.toHaveFocus();
  });

  it('adds a comment to the selected lines', async () => {
    const added = comment({ id: 'c3', author: 'person', fromLine: 1, toLine: 1, title: 'Mine' });
    jest.spyOn(reviewsApi, 'addComment').mockResolvedValue(added);
    renderPanel();
    await card('Zeros in the table');
    act(() =>
      mockSelect({
        selection: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add comment: Line 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Write a title and why.');
    type('Title', 'Mine');
    type('Why', 'Because');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await card('Mine')).toBeInTheDocument();
    expect(reviewsApi.addComment).toHaveBeenCalledWith('note-1', 'r1', {
      type: 'check',
      path: 'taxa.R',
      fromLine: 1,
      toLine: 1,
      title: 'Mine',
      why: 'Because',
      replacement: null,
      link: null,
      linkTitle: null,
    });
  });

  it('refuses lines the file does not have', async () => {
    const add = jest.spyOn(reviewsApi, 'addComment');
    renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    await screen.findByLabelText('Title');
    expect(
      within(screen.getByLabelText('Type'))
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      'Fix',
      'Better with mia',
      'Better with Bioconductor',
      'Check',
      'Not in the packages yet',
    ]);
    type('Title', 'Mine');
    type('Why', 'Because');
    type('First line', '3');
    type('Last line', '9');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('first and last line');
    expect(add).not.toHaveBeenCalled();
  });

  it('shows the comments on the whole repository', async () => {
    renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: /^Whole repository/ }));
    expect(await card('No version file')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    expect(screen.queryByLabelText('First line')).not.toBeInTheDocument();
    expect(
      within(screen.getByLabelText('Type'))
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Check', 'Not in the packages yet']);
  });

  it('copies the finished review', async () => {
    jest.mocked(copy).mockReturnValue(true);
    data.comments[0].mark = 'right';
    data.comments[1].why =
      'Use the ` sign.\n\n<img src="https://x.example/p.png">\n\nThen ` again. ![](https://x.example/q.png)\n\n`<b>`';
    renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: 'Copy review' }));
    const text = jest.mocked(copy).mock.calls[0][0];
    expect(text).toContain('# Code review of owner/paper');
    expect(text).toContain('### Zeros in the table');
    expect(text).toContain('#L2-L3');
    expect(text).not.toContain('noteReview');
    expect(text).not.toContain('<img');
    expect(text).not.toContain('![');
    expect(text).toContain('`<b>`');
  });

  it('is only read in a shared note', async () => {
    mockShare = { isSharedConvo: true, shareId: 'share-1' };
    data.comments = data.comments.map(({ mark: _mark, ...shown }) => shown);
    renderPanel();
    const article = await card('Zeros in the table');
    expect(within(article).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add comment/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/comments marked/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy review' })).toBeInTheDocument();
  });

  it('reads the review again during a reply only when the list has more comments', async () => {
    const { client } = renderPanel(true);
    await card('Zeros in the table');
    await act(() => client.invalidateQueries(['noteReviews']));
    expect(reviewsApi.get).toHaveBeenCalledTimes(1);
    data = {
      ...data,
      comments: [...data.comments, comment({ id: 'c4', fromLine: 4, toLine: 4, title: 'Late' })],
    };
    jest.spyOn(reviewsApi, 'list').mockImplementation(() => Promise.resolve(listed(3)));
    await act(() => client.invalidateQueries(['noteReviews']));
    expect(await card('Late')).toBeInTheDocument();
    expect(reviewsApi.get).toHaveBeenCalledTimes(2);
  });

  it('reads the review once more when the reply that comments on it ends', async () => {
    const { setLive } = renderPanel(true);
    await card('Zeros in the table');
    data = {
      ...data,
      comments: [...data.comments, comment({ id: 'c4', fromLine: 4, toLine: 4, title: 'Late' })],
    };
    setLive(false);
    expect(await card('Late')).toBeInTheDocument();
  });

  it('shows the comments also when the editor cannot be loaded', async () => {
    mockLoad = () => Promise.reject(new Error('blocked'));
    renderPanel();
    expect(await card('Zeros in the table')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The code could not be shown.');
  });

  it('says when the review cannot be loaded, and tries again', async () => {
    jest.spyOn(reviewsApi, 'get').mockRejectedValueOnce(new Error('offline'));
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await card('Zeros in the table')).toBeInTheDocument();
  });

  it('closes with Escape, but not out of a comment being written', async () => {
    const { onClose } = renderPanel();
    await card('Zeros in the table');
    fireEvent.click(screen.getByRole('button', { name: 'Edit comment: Zeros in the table' }));
    type('Title', 'Zeros');
    fireEvent.keyDown(screen.getByLabelText('Title'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Title')).toHaveValue('Zeros');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(await card('Zeros in the table'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});
