import React, { useId } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { NoteCellExecution, NoteExplanation } from '~/data-provider/Notes/notesCellsApi';
import { noteCellsApi } from '~/data-provider/Notes/notesCellsApi';
import { useExplain, ExplainButton, ExplainPanel } from '../Explain';

jest.mock('~/hooks', () => {
  const en: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
  return {
    useLocalize: () => (key: string, values?: Record<string, unknown>) =>
      (en[key] ?? key).replace(/{{(\w+)}}/g, (_, name) => String(values?.[name] ?? '')),
  };
});

jest.mock('@librechat/client', () => ({
  TooltipAnchor: ({
    render: element,
    description,
  }: {
    render: React.ReactElement;
    description: string;
  }) => jest.requireActual('react').cloneElement(element, { title: description }),
}));

jest.mock('~/data-provider/Notes/notesCellsApi', () => ({
  ...jest.requireActual('~/data-provider/Notes/notesCellsApi'),
  noteCellsApi: { explainExecution: jest.fn() },
}));

const explainExecution = noteCellsApi.explainExecution as jest.Mock;

const explanation: NoteExplanation = {
  rows: [
    {
      decision: 'CLR transform with pseudocount 1',
      firstLine: 1,
      lastLine: 1,
      functions: ['transformAssay'],
      check: 'Pseudocount 1 added to all counts',
      books: [{ label: 'OMA › Transformation', url: 'https://oma/transformation' }],
      source: 'model',
    },
    {
      decision: 'No multiple-testing correction found',
      firstLine: 3,
      lastLine: 5,
      functions: ['wilcox.test'],
      check: '',
      books: [],
      source: 'flag',
    },
  ],
  dropped: 1,
  model: 'claude-sonnet-5-5',
  createdAt: '2026-12-01T12:00:00Z',
};

const run = (overrides: Partial<NoteCellExecution> = {}): NoteCellExecution => ({
  id: 'e1',
  cellId: 'c1',
  revisionId: 'r1',
  attempt: 1,
  status: 'completed',
  timeoutSeconds: 600,
  bookRefs: { status: 'not_in_books', shown: null, refs: [], missing: [], book_versions: {} },
  ...overrides,
});

function Harness({ execution, canExplain }: { execution: NoteCellExecution; canExplain: boolean }) {
  const state = useExplain('convo1', execution, canExplain);
  const id = useId();
  return (
    <>
      {state.available && <ExplainButton state={state} panelId={id} />}
      <ExplainPanel state={state} id={id} />
    </>
  );
}

describe('Explain', () => {
  beforeEach(() => explainExecution.mockReset());

  it('asks for an explanation once and shows the checked rows', async () => {
    explainExecution.mockResolvedValue(explanation);
    render(<Harness execution={run()} canExplain />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));

    expect(await screen.findByText('CLR transform with pseudocount 1')).toBeInTheDocument();
    expect(explainExecution).toHaveBeenCalledWith('convo1', 'c1', 'e1');
    expect(screen.getByText('line 1')).toBeInTheDocument();
    expect(screen.getByText('lines 3–5')).toBeInTheDocument();
    expect(screen.getByText('wilcox.test()')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /OMA › Transformation/ })).toHaveAttribute(
      'href',
      'https://oma/transformation',
    );
    expect(screen.getByLabelText("Found by OmicsBase's own check, not by the model")).toBeTruthy();
    expect(screen.getByText(/Listed by Claude Sonnet 5\.5/)).toHaveTextContent(
      'Rows left out because their lines did not match the code: 1.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));
    expect(screen.queryByTestId('note-cell-explanation')).not.toBeInTheDocument();
    expect(explainExecution).toHaveBeenCalledTimes(1);
  });

  it('shows a stored explanation to a share viewer without asking again', () => {
    render(<Harness execution={run({ explanation })} canExplain={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));

    expect(screen.getByTestId('note-cell-explanation')).toBeInTheDocument();
    expect(explainExecution).not.toHaveBeenCalled();
  });

  it('offers nothing to a viewer when there is no stored explanation, or before the run ends', () => {
    const { rerender } = render(<Harness execution={run()} canExplain={false} />);
    expect(screen.queryByTestId('note-cell-explain')).not.toBeInTheDocument();

    rerender(<Harness execution={run({ status: 'running' })} canExplain />);
    expect(screen.queryByTestId('note-cell-explain')).not.toBeInTheDocument();
  });

  it('says why when the explanation cannot be made', async () => {
    explainExecution.mockRejectedValue({ response: { data: { code: 'no_balance' } } });
    render(<Harness execution={run()} canExplain />);

    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Not enough balance to explain this cell.',
    );
  });
});
