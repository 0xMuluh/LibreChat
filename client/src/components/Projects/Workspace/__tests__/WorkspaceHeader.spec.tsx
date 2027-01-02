import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { addAddonSlots, resetAddonSlots } from '~/addons/registry';
import WorkspaceHeader from '../WorkspaceHeader';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('../PublishButton', () => () => <button type="button">{'publish'}</button>);

afterEach(() => resetAddonSlots());

describe('WorkspaceHeader', () => {
  it("draws an add-on's part for this report before the publish button", () => {
    const Chip = ({ projectId }: { projectId: string }) => <span>{`chip ${projectId}`}</span>;
    addAddonSlots({
      noteHeaders: [],
      reportHeaders: [{ addon: 'signoff', Component: Chip }],
      sidebarLinks: [],
      settingsTabs: [],
    });
    const props = { project: {}, projectId: 'p-1', projectName: 'Gut', viewMode: 'quarto' };

    render(<WorkspaceHeader {...(props as React.ComponentProps<typeof WorkspaceHeader>)} />, {
      wrapper: MemoryRouter,
    });

    const chip = screen.getByText('chip p-1');
    const publish = screen.getByRole('button', { name: 'publish' });
    expect(chip.compareDocumentPosition(publish)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});
