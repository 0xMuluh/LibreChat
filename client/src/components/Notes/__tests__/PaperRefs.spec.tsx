import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import { noteCellsApi } from '~/data-provider/Notes/notesCellsApi';
import { PaperRefs, replyText } from '../PaperRefs';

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

const paper = {
  title: 'Genomic and probiotic characterization of newly isolated Akkermansia strains',
  authors: 'Dai J, Li Z, Zheng C et al.',
  journal: 'World journal of microbiology & biotechnology',
  year: '2026',
  doi: '10.1007/s11274-026-05386-y',
  pmid: '42993212',
  pmcid: '',
  url: 'https://doi.org/10.1007/s11274-026-05386-y',
  preprint: false,
};

const text = (value: string) =>
  [{ type: ContentTypes.TEXT, text: value }] as unknown as TMessageContentParts[];

function renderRefs(content: TMessageContentParts[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PaperRefs conversationId="note-1" messageId="m1" content={content} />
    </QueryClientProvider>,
  );
}

describe('PaperRefs', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads the text parts only', () => {
    const content = [
      { type: ContentTypes.TEXT, text: 'one' },
      { type: ContentTypes.TOOL_CALL, tool_call: { name: 'search_literature' } },
      { type: ContentTypes.TEXT, text: { value: 'two' } },
    ] as unknown as TMessageContentParts[];
    expect(replyText(content)).toBe('one\n\ntwo');
  });

  it('does not ask when the reply cites nothing', () => {
    const spy = jest.spyOn(noteCellsApi, 'getCitations');
    const { container } = renderRefs(text('Shannon diversity was lower in the treated group.'));
    expect(spy).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('links papers the note found and flags the rest', async () => {
    jest.spyOn(noteCellsApi, 'getCitations').mockResolvedValue({
      matched: [paper],
      unmatched: [
        { kind: 'doi', value: '10.1000/invented' },
        { kind: 'pmid', value: '123456' },
      ],
    });
    renderRefs(text('As Dai et al. (doi:10.1007/s11274-026-05386-y) and 10.1000/invented report.'));
    const link = await screen.findByRole('link', { name: 'Dai J et al. 2026' });
    expect(link).toHaveAttribute('href', paper.url);
    expect(
      screen.getByText("Not found in this note's searches: 10.1000/invented, PMID 123456"),
    ).toBeInTheDocument();
    expect(noteCellsApi.getCitations).toHaveBeenCalledWith('note-1', 'm1');
  });

  it('shows nothing when the check finds no identifiers', async () => {
    const spy = jest
      .spyOn(noteCellsApi, 'getCitations')
      .mockResolvedValue({ matched: [], unmatched: [] });
    const { container } = renderRefs(text('PMID: 42993212'));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
