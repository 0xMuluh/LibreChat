import React, { useId } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { NoteCellExecution } from '~/data-provider/Notes/notesCellsApi';
import { useExplain, inlineParts, ExplainButton, ExplainPanel } from '../Explain';
import { BookRefs } from '../BookRefs';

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

const daa = 'https://bioconductor.org/books/release/OMA/pages/differential_abundance.html';
const choices = [
  `Age is compared with a Wilcoxon rank-sum test per genus ([OMA › Differential abundance](${daa})).`,
  '',
  `\`exact = FALSE\` uses the normal approximation. The p-values are adjusted with BH [OMA › Differential abundance](${daa}).`,
].join('\n');

const run = (overrides: Partial<NoteCellExecution> = {}): NoteCellExecution => ({
  id: 'e1',
  cellId: 'c1',
  revisionId: 'r1',
  attempt: 1,
  status: 'completed',
  timeoutSeconds: 600,
  bookRefs: null,
  choices,
  ...overrides,
});

function Harness({ execution }: { execution: NoteCellExecution }) {
  const state = useExplain(execution);
  const id = useId();
  return (
    <>
      <BookRefs
        bookRefs={execution.bookRefs}
        action={state.choices ? <ExplainButton state={state} panelId={id} /> : null}
      />
      <ExplainPanel state={state} id={id} />
    </>
  );
}

describe('Explain', () => {
  it('shows the analysis choices with each book section as a numbered citation', () => {
    render(<Harness execution={run()} />);
    const button = screen.getByRole('button', { name: 'Explain' });
    expect(button).toHaveAttribute('title', 'Explain the analysis choices');

    fireEvent.click(button);

    const panel = screen.getByTestId('note-cell-explanation');
    expect(panel.querySelectorAll('p')).toHaveLength(2);
    expect(panel).toHaveTextContent('Wilcoxon rank-sum test per genus [1].');
    expect(screen.getByText('exact = FALSE').tagName).toBe('CODE');
    const links = screen.getAllByRole('link', { name: /OMA › Differential abundance/ });
    expect(links).toHaveLength(2);
    expect(links.map((link) => link.textContent)).toEqual(['[1]', '[1]']);
    expect(links[0]).toHaveAttribute('href', daa);
    expect(links[0]).toHaveAttribute('title', 'OMA › Differential abundance');

    fireEvent.click(button);
    expect(screen.queryByTestId('note-cell-explanation')).not.toBeInTheDocument();
  });

  it('offers nothing without choices, or before the run completes', () => {
    const { rerender } = render(<Harness execution={run({ choices: null })} />);
    expect(screen.queryByTestId('note-cell-explain')).not.toBeInTheDocument();

    rerender(<Harness execution={run({ status: 'running' })} />);
    expect(screen.queryByTestId('note-cell-explain')).not.toBeInTheDocument();
  });
});

describe('inlineParts', () => {
  it('keeps the brackets of the sentence and links only web addresses', () => {
    expect(inlineParts('(a test [B](https://b)) and [C](javascript:x)')).toEqual([
      '(a test ',
      { label: 'B', url: 'https://b' },
      ') and ',
      'C',
    ]);
    expect(inlineParts('**bold** `x`')).toEqual(['bold ', { code: 'x' }]);
  });

  it('reads an HTML anchor as a link, and links only web addresses', () => {
    expect(
      inlineParts(
        'Mean shares. <a href="https://bioconductor.org/books/release/OMA/pages/community.html">OMA › Community composition</a> and <a href=\'javascript:x\'>D</a>',
      ),
    ).toEqual([
      'Mean shares. ',
      {
        label: 'OMA › Community composition',
        url: 'https://bioconductor.org/books/release/OMA/pages/community.html',
      },
      ' and ',
      'D',
    ]);
  });
});
