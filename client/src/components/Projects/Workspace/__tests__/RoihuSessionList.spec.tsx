import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import RoihuSessionList from '../RoihuSessionList';

const THIS = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);

const mockGet = jest.fn();
const mockDelete = jest.fn();
const mockNavigate = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: {
    get: (url: string) => mockGet(url),
    delete: (url: string) => mockDelete(url),
  },
}));
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('~/data-provider/Projects/queries', () => ({
  useProjectQuery: (id: string) => ({
    data: { name: id === 'b'.repeat(24) ? 'Sequencing run' : 'Mine' },
  }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, string>) =>
    vars ? `${key} ${Object.values(vars).join(' ')}` : key,
}));

beforeEach(() => {
  mockGet.mockReset();
  mockDelete.mockReset();
  mockNavigate.mockReset();
});

describe('RoihuSessionList', () => {
  it("stays hidden while this report's own session is the only one", async () => {
    mockGet.mockResolvedValue({ sessions: [{ state: 'running', report: THIS }] });
    const { container } = render(<RoihuSessionList reportId={THIS} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/roihu/sessions'));
    expect(container).toBeEmptyDOMElement();
  });

  it("lists every session, this report's first, and opens or stops another report's", async () => {
    mockGet.mockResolvedValue({
      sessions: [
        { state: 'queued', report: OTHER, project: 'project_2022951', cores: 32, memory: 64 },
        { state: 'running', report: THIS, project: 'project_2022951', cores: 8, memory: 32 },
      ],
    });
    mockDelete.mockResolvedValue({ state: 'ended' });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<RoihuSessionList reportId={THIS} />);
    const items = await screen.findAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Mine');
    expect(items[0]).toHaveTextContent('com_roihu_list_this');
    expect(items[1]).toHaveTextContent('Sequencing run');
    expect(items[1]).toHaveTextContent('com_roihu_list_queued');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'com_roihu_list_open' }));
    expect(mockNavigate).toHaveBeenCalledWith(`/projects/${OTHER}?tab=workspace`);
    await user.click(screen.getByRole('button', { name: 'com_roihu_list_stop' }));
    expect(mockDelete).toHaveBeenCalledWith(`/api/roihu/session?report=${OTHER}`);
  });
});
