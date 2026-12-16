import React from 'react';
import axios from 'axios';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { InteractivePage } from '../types';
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

const none = { items: [], skipped: 0 };

const renderOutput = () =>
  render(
    <Output
      execution={null}
      stdout=""
      executionError={null}
      authPlotUrls={[]}
      pages={none}
      structures={none}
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
        pages={none}
        structures={none}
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
  const show = (page: InteractivePage, skipped = 0) =>
    render(
      <Output
        execution={null}
        stdout=""
        executionError={null}
        authPlotUrls={[]}
        pages={{ items: [page], skipped }}
        structures={none}
        tables={[]}
      />,
    );

  it('shows the page as the frame’s own document, running scripts with no origin of its own', () => {
    show({ id: 'w1', name: 'widget_001.html', html: '<p>figure</p>' });

    const frame = screen.getByTestId('note-cell-interactive-frame');
    expect(frame).toHaveAttribute('srcdoc', '<p>figure</p>');
    expect(frame).not.toHaveAttribute('src');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
  });

  it('takes the figure down once its page navigates the frame away', () => {
    show({ id: 'w1', name: 'widget_001.html', html: '<p>figure</p>', downloadUrl: url });

    fireEvent.load(screen.getByTestId('note-cell-interactive-frame'));
    expect(screen.getByTestId('note-cell-interactive-frame')).toBeInTheDocument();
    fireEvent.load(screen.getByTestId('note-cell-interactive-frame'));

    expect(screen.queryByTestId('note-cell-interactive-frame')).not.toBeInTheDocument();
    expect(screen.getByTestId('note-cell-interactive-left')).toHaveTextContent(
      'tried to open another page',
    );
    expect(screen.getByLabelText('Download widget_001.html')).toBeInTheDocument();
  });

  it('takes the figure down as soon as its page starts to leave, on its own frame’s word only', () => {
    show({ id: 'w1', name: 'widget_001.html', html: '<p>figure</p>', downloadUrl: url });
    const frame = screen.getByTestId('note-cell-interactive-frame') as HTMLIFrameElement;
    const leave = (source: MessageEventSource | null) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', { data: 'omicsbase:figure-left', source }),
        );
      });

    leave(window);
    expect(screen.getByTestId('note-cell-interactive-frame')).toBeInTheDocument();
    leave(frame.contentWindow);
    expect(screen.queryByTestId('note-cell-interactive-frame')).not.toBeInTheDocument();
    expect(screen.getByTestId('note-cell-interactive-left')).toBeInTheDocument();
  });

  it('keeps the figure when the reader leaves the note itself', () => {
    show({ id: 'w1', name: 'widget_001.html', html: '<p>figure</p>' });
    const frame = screen.getByTestId('note-cell-interactive-frame') as HTMLIFrameElement;

    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
      window.dispatchEvent(
        new MessageEvent('message', { data: 'omicsbase:figure-left', source: frame.contentWindow }),
      );
    });

    expect(screen.getByTestId('note-cell-interactive-frame')).toBeInTheDocument();
  });

  it('says so, and keeps the download, when the page is too large to show', () => {
    show({ id: 'w1', name: 'widget_001.html', unavailable: 'too_large', downloadUrl: url });

    expect(screen.queryByTestId('note-cell-interactive-frame')).not.toBeInTheDocument();
    expect(screen.getByText(/too large to show here/)).toBeInTheDocument();
    expect(screen.getByLabelText('Download widget_001.html')).toBeInTheDocument();
  });

  it('says how many figures past the first four are not shown', () => {
    show({ id: 'w1', name: 'widget_001.html', html: '<p>figure</p>' }, 3);

    expect(screen.getByTestId('note-cell-interactive-skipped')).toHaveTextContent(
      'past the first four: 3',
    );
  });
});
