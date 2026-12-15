import React from 'react';
import axios from 'axios';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { triggerDownload } from '~/utils';
import { Output } from '../Output';

const mockShowToast = jest.fn();

jest.mock('axios');
jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  triggerDownload: jest.fn(),
}));
jest.mock('~/hooks', () => {
  const en: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
  return {
    useLocalize: () => (key: string, values?: Record<string, unknown>) =>
      (en[key] ?? key).replace(/{{(\w+)}}/g, (_, name) => String(values?.[name] ?? '')),
  };
});
jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: mockShowToast }),
  TooltipAnchor: ({ render: element }: { render: React.ReactElement }) => element,
}));
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

const url = '/api/notes/c1/cells/a/executions/b/artifacts/t1/content';
const table = { file: 'counts.csv', rows: 2, cols: 3, markdown: '| a |', url };

const renderOutput = () =>
  render(
    <Output
      execution={null}
      stdout=""
      executionError={null}
      authPlotUrls={[]}
      pages={[]}
      structures={[]}
      tables={[table]}
    />,
  );

describe('Output table download', () => {
  beforeEach(() => jest.clearAllMocks());

  it('fetches the table with the signed-in client and saves it', async () => {
    global.URL.createObjectURL = jest.fn(() => 'blob:counts');
    (axios.get as jest.Mock).mockResolvedValue({ data: new Blob(['a,b\n']) });
    renderOutput();

    fireEvent.click(screen.getByLabelText('Download counts.csv'));

    await waitFor(() => expect(triggerDownload).toHaveBeenCalledWith('blob:counts', 'counts.csv'));
    expect(axios.get).toHaveBeenCalledWith(url, { responseType: 'blob' });
  });

  it('says so when the download fails', async () => {
    (axios.get as jest.Mock).mockRejectedValue(new Error('404'));
    renderOutput();

    fireEvent.click(screen.getByLabelText('Download counts.csv'));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' })),
    );
    expect(triggerDownload).not.toHaveBeenCalled();
  });
});

describe('Output console', () => {
  const text = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
  const run = (status: 'completed' | 'running') => ({
    id: 'e1',
    cellId: 'c1',
    revisionId: 'r1',
    attempt: 1,
    status,
    timeoutSeconds: 600,
  });
  const show = (stdout: string, status: 'completed' | 'running' = 'completed') =>
    render(
      <Output
        execution={run(status)}
        stdout={stdout}
        executionError={null}
        authPlotUrls={[]}
        pages={[]}
        structures={[]}
        tables={[]}
      />,
    );
  const consoleText = () => screen.getByTestId('note-cell-console').textContent ?? '';

  it('opens a long console 20 lines at first, then 200 more at a time, all, or back to 20', () => {
    show(text(250));
    expect(consoleText()).toContain('line 20');
    expect(consoleText()).not.toContain('line 21');

    fireEvent.click(screen.getByRole('button', { name: 'Show 200 more lines' }));
    expect(consoleText()).toContain('line 220');
    expect(consoleText()).not.toContain('line 221');

    fireEvent.click(screen.getByRole('button', { name: 'Show all 250 lines' }));
    expect(consoleText()).toContain('line 250');
    expect(screen.queryByRole('button', { name: /more lines/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(consoleText()).not.toContain('line 21');
  });

  it('shows short output whole, and the last 40 lines while the cell runs', () => {
    const { unmount } = show(text(12));
    expect(consoleText()).toContain('line 12');
    expect(screen.queryByRole('button', { name: /Show/ })).not.toBeInTheDocument();
    unmount();

    show(text(100), 'running');
    expect(consoleText()).toContain('line 100');
    expect(consoleText()).not.toContain('line 60\n');
    expect(screen.queryByRole('button', { name: /Show/ })).not.toBeInTheDocument();
  });
});

describe('Output interactive figures', () => {
  const show = (page: Parameters<typeof Output>[0]['pages'][number]) =>
    render(
      <Output
        execution={null}
        stdout=""
        executionError={null}
        authPlotUrls={[]}
        pages={[page]}
        structures={[]}
        tables={[]}
      />,
    );

  it('shows the page in a frame that runs scripts and has no origin of its own', () => {
    show({ id: 'w1', name: 'widget_001.html', url: 'blob:figure', bytes: 400_000 });

    const frame = screen.getByTestId('note-cell-interactive-frame');
    expect(frame).toHaveAttribute('src', 'blob:figure');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('says so, and keeps the download, when the page is too large to show', () => {
    show({
      id: 'w1',
      name: 'widget_001.html',
      bytes: 90_000_000,
      unavailable: 'too_large',
      downloadUrl: url,
    });

    expect(screen.queryByTestId('note-cell-interactive-frame')).not.toBeInTheDocument();
    expect(screen.getByText(/too large to show here/)).toBeInTheDocument();
    expect(screen.getByLabelText('Download widget_001.html')).toBeInTheDocument();
  });
});
