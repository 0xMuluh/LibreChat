import React from 'react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';

let mockCanCreate = true;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useProjectsAccess: () => ({ loaded: true, canUse: true, canCreate: mockCanCreate }),
}));

jest.mock('@librechat/client', () => {
  const { forwardRef } = jest.requireActual<typeof import('react')>('react');
  const Button = forwardRef<HTMLButtonElement, React.ComponentProps<'button'>>(
    function Button(props, ref) {
      return <button ref={ref} {...props} />;
    },
  );
  return {
    Button,
    ActionIcon: () => null,
    TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
  };
});

/** Stands in for the dialog: shows whether it is open and lets a test finish creating. */
jest.mock('~/components/Projects/ProjectCreateDialog', () => ({
  __esModule: true,
  default: ({ open, onCreated }: { open: boolean; onCreated?: (project: TChatProject) => void }) =>
    open ? (
      <button
        type="button"
        data-testid="create-dialog"
        onClick={() => onCreated?.({ _id: 'p1', name: 'Infants' } as TChatProject)}
      />
    ) : null,
}));

import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import NewProjectButton from '../NewProjectButton';

let path = '';
function Where() {
  path = useLocation().pathname;
  return null;
}

const renderButton = (
  props: React.ComponentProps<typeof NewProjectButton> = {},
  store = createStore(),
) =>
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/c/new']}>
        <NewProjectButton {...props} />
        <Where />
      </MemoryRouter>
    </Provider>,
  );

describe('NewProjectButton', () => {
  afterEach(() => {
    mockCanCreate = true;
    path = '';
    cleanup();
  });

  it('is absent for a role that cannot create projects', () => {
    mockCanCreate = false;
    renderButton();
    expect(screen.queryByTestId('nav-new-project-button')).toBeNull();
  });

  it('opens the create dialog and goes to the new project', () => {
    const onNavigate = jest.fn();
    renderButton({ onNavigate });
    expect(screen.queryByTestId('create-dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('nav-new-project-button'));
    fireEvent.click(screen.getByTestId('create-dialog'));
    expect(path).toBe('/projects/p1');
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('asks an editor with unsaved edits before it leaves for the new project', () => {
    const asked: Array<() => void> = [];
    const store = createStore();
    store.set(leaveGuardAtom, () => (go: () => void) => asked.push(go));
    renderButton({}, store);
    fireEvent.click(screen.getByTestId('nav-new-project-button'));
    fireEvent.click(screen.getByTestId('create-dialog'));
    expect(path).toBe('/c/new');
    expect(asked).toHaveLength(1);
    act(() => asked[0]());
    expect(path).toBe('/projects/p1');
  });

  it('labels the icon for assistive tech and leaves the row to its visible text', () => {
    renderButton();
    expect(screen.getByTestId('nav-new-project-button')).toHaveAttribute(
      'aria-label',
      'com_ui_new_project',
    );
    cleanup();
    renderButton({ layout: 'row' });
    expect(screen.getByTestId('nav-new-project-button')).not.toHaveAttribute('aria-label');
  });
});
