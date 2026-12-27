import React from 'react';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReviewSlotContext, openReviewAtom } from '../Review/state';
import { reviewsApi } from '~/data-provider/Notes/reviewsApi';
import { ReviewToolCall } from '../Review/ToolCard';

let mockShare = {};
let mockConversationId = 'note-1';
const mockPart = React.createContext({ messageId: 'm1', partIndex: 0 });

jest.mock('~/hooks', () => {
  const en: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
  return {
    useLocalize: () => (key: string, values?: Record<string, unknown>) =>
      (en[key] ?? en[`${key}_${values?.count === 1 ? 'one' : 'other'}`] ?? key).replace(
        /{{(\w+)}}/g,
        (_, name) => String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('~/Providers', () => ({
  useShareContext: () => mockShare,
  useMessageContext: () => ({
    conversationId: mockConversationId,
    ...jest.requireActual<typeof import('react')>('react').useContext(mockPart),
  }),
}));

const generic = 'generic card';
const args = JSON.stringify({ repository: 'https://github.com/owner/paper' });
const header = '<!-- noteReview reviewId=r1 -->\n[review_id: "r1"]';

function renderCard(
  props: Partial<React.ComponentProps<typeof ReviewToolCall>>,
  { slot = true } = {},
) {
  const store = createStore();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Provider store={store}>
        <ReviewSlotContext.Provider value={slot}>
          <ReviewToolCall
            name="start_code_review_mcp_notethreads"
            args={args}
            running={false}
            fallback={<div>{generic}</div>}
            {...props}
          />
        </ReviewSlotContext.Provider>
      </Provider>
    </QueryClientProvider>,
  );
  return store;
}

describe('ReviewToolCall', () => {
  beforeEach(() => {
    mockShare = {};
    mockConversationId = 'note-1';
    jest.spyOn(reviewsApi, 'list').mockResolvedValue({
      reviews: [
        { id: 'r1', repository: 'owner/paper', commit: 'abc', counts: { comments: 5, marked: 2 } },
      ],
    });
  });

  it('says that the scripts are read while the call runs', () => {
    renderCard({ running: true });
    expect(screen.getByText('owner/paper')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Reading the scripts…');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(reviewsApi.list).not.toHaveBeenCalled();
  });

  it('shows the number of comments and opens and closes the review', async () => {
    const store = renderCard({ output: header });
    expect(await screen.findByText('5 comments')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('noteReview');

    fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
    expect(store.get(openReviewAtom)).toEqual({ conversationId: 'note-1', reviewId: 'r1' });

    fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
    expect(store.get(openReviewAtom)).toBeNull();
  });

  it('says nothing of the number of comments while it is not known', async () => {
    jest.spyOn(reviewsApi, 'list').mockRejectedValue(new Error('offline'));
    renderCard({ output: header });
    await waitFor(() => expect(reviewsApi.list).toHaveBeenCalled());
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Open review' })).toBeInTheDocument();
  });

  it('shows how many comments a call added, with the repository of their review', async () => {
    renderCard({
      name: 'add_review_comments',
      args: '{"review_id":"r1"}',
      output: '<!-- noteReview reviewId=r1 added=1 refused=2 -->\n1 comment saved',
    });
    expect(await screen.findByText('owner/paper')).toBeInTheDocument();
    expect(screen.getByText('1 comment added')).toBeInTheDocument();
  });

  it('opens by the id of the share in a shared note', () => {
    mockShare = { isSharedConvo: true, shareId: 'share-1' };
    const store = renderCard({ output: header });
    fireEvent.click(screen.getByRole('button', { name: 'Open review' }));
    expect(store.get(openReviewAtom)).toEqual({ conversationId: 'share-1', reviewId: 'r1' });
  });

  it('offers no button where there is no panel, or the note is not saved yet', () => {
    renderCard({ output: header }, { slot: false });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    mockConversationId = 'new';
    renderCard({ output: header });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  describe('with several calls on one review', () => {
    const add = (count: number) => `<!-- noteReview reviewId=r1 added=${count} refused=0 -->`;
    type Call = { name: string; output?: string; messageId?: string };

    /** The calls of a reply in their order; the store stays when they are drawn again. */
    const reply = (calls: Call[]) => (
      <QueryClientProvider client={client}>
        <Provider store={store}>
          <ReviewSlotContext.Provider value={true}>
            {calls.map(({ name, output, messageId = 'm1' }, partIndex) => (
              <mockPart.Provider key={partIndex} value={{ messageId, partIndex }}>
                <ReviewToolCall
                  name={name}
                  args={args}
                  output={output}
                  running={output === undefined}
                  fallback={<div>{generic}</div>}
                />
              </mockPart.Provider>
            ))}
          </ReviewSlotContext.Provider>
        </Provider>
      </QueryClientProvider>
    );
    let client: QueryClient;
    let store: ReturnType<typeof createStore>;
    beforeEach(() => {
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      store = createStore();
    });

    it('shows one card in a reply, which says when comments are being added', async () => {
      const start = { name: 'start_code_review', output: header };
      const { rerender } = render(reply([start, { name: 'add_review_comments' }]));
      expect(screen.getAllByTestId('note-review-card')).toHaveLength(1);
      expect(screen.getByRole('status')).toHaveTextContent('Adding comments…');

      rerender(
        reply([
          start,
          { name: 'add_review_comments', output: add(2) },
          { name: 'add_review_comments', output: add(3) },
        ]),
      );
      expect(await screen.findByText('5 comments')).toBeInTheDocument();
      expect(screen.getAllByTestId('note-review-card')).toHaveLength(1);
    });

    it('counts all comments a later reply added in its one card', () => {
      render(
        reply([
          { name: 'start_code_review', output: header, messageId: 'm0' },
          { name: 'add_review_comments', output: add(2) },
          { name: 'add_review_comments', output: add(1) },
        ]),
      );
      expect(screen.getAllByTestId('note-review-card')).toHaveLength(2);
      expect(screen.getByText('3 comments added')).toBeInTheDocument();
    });

    it('keeps a card for each review, and a call that failed', () => {
      const other = '<!-- noteReview reviewId=r2 -->';
      render(
        reply([
          { name: 'start_code_review', output: header },
          { name: 'start_code_review', output: other },
          { name: 'start_code_review' },
          { name: 'add_review_comments', output: 'The code review tool did nothing: full.' },
        ]),
      );
      expect(screen.getAllByTestId('note-review-card')).toHaveLength(3);
      expect(screen.getByText(generic)).toBeInTheDocument();
    });
  });

  it('leaves a call that did nothing to the generic card', () => {
    renderCard({ output: 'The code review tool did nothing: not found, or private.' });
    expect(screen.getByText(generic)).toBeInTheDocument();
  });
});
