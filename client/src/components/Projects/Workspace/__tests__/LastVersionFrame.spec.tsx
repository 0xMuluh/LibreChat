import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import LastVersionFrame from '../LastVersionFrame';

const mockGet = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { get: (url: string) => mockGet(url) },
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

describe('LastVersionFrame', () => {
  it('shows the last saved version of the report', async () => {
    mockGet.mockResolvedValue({
      snapshot: { url: '/r/last--abc/', takenAt: '2026-12-11T15:00:00Z' },
    });
    render(<LastVersionFrame reportId="64b0000000000000000000aa" />);
    expect(await screen.findByTitle('com_report_last_version_title')).toHaveAttribute(
      'src',
      '/r/last--abc/',
    );
    expect(mockGet).toHaveBeenCalledWith('/api/reports/project/64b0000000000000000000aa/last');
  });

  it('says so when the report has no saved version', async () => {
    mockGet.mockResolvedValue({ snapshot: null });
    render(<LastVersionFrame reportId="64b0000000000000000000aa" />);
    expect(await screen.findByText('com_report_last_version_none')).toBeInTheDocument();
    expect(screen.queryByTitle('com_report_last_version_title')).not.toBeInTheDocument();
  });
});
