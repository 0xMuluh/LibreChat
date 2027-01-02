import React from 'react';
import { render, screen, act } from '@testing-library/react';
import type { AddonModule } from '../loader';
import type { AddonHost } from '../host';
import { AddonNoteHeaders, AddonReportHeaders } from '../slots';
import { addonRefusalText, addonRefusalOf } from '../refusal';
import { useAddonSlots, resetAddonSlots } from '../registry';
import { loadAddonModules } from '../loader';
import { addonUrl } from '../host';

const mockAuthenticatedFetch = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args) },
}));

jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

const user = { id: 'u1', name: 'Rita Reviewer', role: 'USER' };
const toast = jest.fn();

function moduleResponse(status = 200) {
  return { ok: status < 400, status, text: async () => `source of ${status}` };
}

beforeEach(() => {
  resetAddonSlots();
  mockAuthenticatedFetch.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function Slots() {
  const slots = useAddonSlots();
  return (
    <ul>
      {slots.sidebarLinks.map((link) => (
        <li key={link.id}>{`link ${link.id} ${link.title}`}</li>
      ))}
      {slots.settingsTabs.map((tab) => (
        <li key={tab.id}>{`tab ${tab.id} ${tab.title}`}</li>
      ))}
    </ul>
  );
}

describe('loadAddonModules', () => {
  it('fetches each module with the token, and fills the slots its register filled', async () => {
    mockAuthenticatedFetch.mockResolvedValue(moduleResponse());
    let received: AddonHost | undefined;
    const module: AddonModule = {
      register(host) {
        received = host;
        const Panel = () => null;
        host.addSidebarLink({ id: 'reviews', title: 'Reviews', Component: Panel });
        host.addSettingsTab({ id: 'records', title: 'Sign-off', Component: Panel });
      },
    };
    const importModule = jest.fn(async () => module);
    render(<Slots />);

    await act(() =>
      loadAddonModules(
        [{ name: 'signoff', capabilities: ['ext:signoff:reviewer'] }],
        { user, toast },
        importModule,
      ),
    );

    expect(mockAuthenticatedFetch).toHaveBeenCalledWith('/api/addons/signoff/client.js');
    expect(importModule).toHaveBeenCalledWith('source of 200');
    expect(received?.version).toBe(1);
    expect(received?.capabilities).toEqual(['ext:signoff:reviewer']);
    expect(received?.user).toEqual(user);
    expect(received?.React).toBe(React);
    expect(screen.getByText('link signoff-reviews Reviews')).toBeInTheDocument();
    expect(screen.getByText('tab signoff-records Sign-off')).toBeInTheDocument();
  });

  it('leaves out an add-on that fails, with nothing it registered, and loads the others', async () => {
    mockAuthenticatedFetch.mockImplementation(async (url: string) =>
      moduleResponse(url.includes('missing') ? 404 : 200),
    );
    const Panel = () => null;
    const modules: Record<string, AddonModule> = {
      'source of 200': {
        register(host) {
          host.addSidebarLink({ id: 'x', title: host.name, Component: Panel });
          if (host.name === 'throws') {
            throw new Error('bad');
          }
        },
      },
    };
    render(<Slots />);

    await act(() =>
      loadAddonModules(
        [
          { name: 'missing', capabilities: [] },
          { name: 'throws', capabilities: [] },
          { name: 'budgets', capabilities: [] },
        ],
        { user, toast },
        async (text) => modules[text],
      ),
    );

    expect(screen.getByText('link budgets-x budgets')).toBeInTheDocument();
    expect(screen.queryByText(/throws/)).not.toBeInTheDocument();
    expect(console.error).toHaveBeenCalledWith(
      '[addons] The screens of missing could not be loaded',
      expect.objectContaining({ message: 'the module answered 404' }),
    );
    expect(console.error).toHaveBeenCalledWith(
      '[addons] The screens of throws could not be loaded',
      expect.objectContaining({ message: 'bad' }),
    );
  });

  it('refuses a module without register and a slot without a title', async () => {
    mockAuthenticatedFetch.mockResolvedValue(moduleResponse());
    await loadAddonModules(
      [{ name: 'empty', capabilities: [] }],
      { user, toast },
      async () => ({}) as AddonModule,
    );
    await loadAddonModules([{ name: 'untitled', capabilities: [] }], { user, toast }, async () => ({
      register: (host: AddonHost) =>
        host.addSettingsTab({ id: 'x', Component: () => null } as unknown as Parameters<
          AddonHost['addSettingsTab']
        >[0]),
    }));

    expect(console.error).toHaveBeenCalledWith(
      '[addons] The screens of empty could not be loaded',
      expect.objectContaining({ message: 'the module exports no register function' }),
    );
    expect(console.error).toHaveBeenCalledWith(
      '[addons] The screens of untitled could not be loaded',
      expect.objectContaining({ message: 'addSettingsTab needs an id and a title' }),
    );
  });

  it("gives the module a fetch relative to the add-on's routes", async () => {
    mockAuthenticatedFetch.mockResolvedValue(moduleResponse());
    let host: AddonHost | undefined;
    await loadAddonModules([{ name: 'budgets', capabilities: [] }], { user, toast }, async () => ({
      register: (h: AddonHost) => {
        host = h;
      },
    }));

    await host?.fetch('groups', { method: 'GET' });
    await host?.fetch('/api/admin/groups');
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith('/api/addons/budgets/groups', {
      method: 'GET',
    });
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith('/api/admin/groups', undefined);
    expect(addonUrl('signoff', 'reviews')).toBe('/api/addons/signoff/reviews');
  });
});

describe('AddonNoteHeaders', () => {
  it('draws each add-on header part for the note, and a part that crashes draws nothing', async () => {
    mockAuthenticatedFetch.mockResolvedValue(moduleResponse());
    const Chip = ({ conversationId, isOwner }: { conversationId: string; isOwner: boolean }) => (
      <span>{`chip ${conversationId} ${isOwner ? 'owner' : 'reader'}`}</span>
    );
    const Broken = () => {
      throw new Error('crash');
    };
    await loadAddonModules([{ name: 'signoff', capabilities: [] }], { user, toast }, async () => ({
      register: (host: AddonHost) => {
        host.addNoteHeader(Broken);
        host.addNoteHeader(Chip);
      },
    }));

    render(<AddonNoteHeaders conversationId="c-1" isOwner />);

    expect(screen.getByText('chip c-1 owner')).toBeInTheDocument();
    expect(console.error).toHaveBeenCalledWith(
      '[addons] A screen of signoff failed',
      expect.objectContaining({ message: 'crash' }),
      expect.anything(),
    );
  });
});

describe('AddonReportHeaders', () => {
  it('draws each add-on part for the report, and a part that crashes draws nothing', async () => {
    mockAuthenticatedFetch.mockResolvedValue(moduleResponse());
    const Chip = ({ projectId }: { projectId: string }) => <span>{`chip ${projectId}`}</span>;
    const Broken = () => {
      throw new Error('crash');
    };
    await loadAddonModules([{ name: 'signoff', capabilities: [] }], { user, toast }, async () => ({
      register: (host: AddonHost) => {
        host.addReportHeader(Broken);
        host.addReportHeader(Chip);
      },
    }));

    const { container } = render(<AddonReportHeaders projectId="p-1" />);

    expect(container).toHaveTextContent(/^chip p-1$/);
    expect(console.error).toHaveBeenCalledWith(
      '[addons] A screen of signoff failed',
      expect.objectContaining({ message: 'crash' }),
      expect.anything(),
    );
  });

  it('draws nothing without an add-on, and refuses a part that is no component', async () => {
    mockAuthenticatedFetch.mockResolvedValue(moduleResponse());
    await loadAddonModules([{ name: 'signoff', capabilities: [] }], { user, toast }, async () => ({
      register: (host: AddonHost) => host.addReportHeader(undefined as never),
    }));

    const { container } = render(<AddonReportHeaders projectId="p-1" />);

    expect(container).toBeEmptyDOMElement();
    expect(console.error).toHaveBeenCalledWith(
      '[addons] The screens of signoff could not be loaded',
      expect.objectContaining({ message: 'addReportHeader needs a Component' }),
    );
  });
});

describe('add-on refusals', () => {
  it('reads the reason of a 402 or 423 only', () => {
    expect(addonRefusalText(402, { error: 'No budget left.' })).toBe('No budget left.');
    expect(addonRefusalText(423, { error: 'This note is signed off.' })).toBe(
      'This note is signed off.',
    );
    expect(addonRefusalText(403, { error: 'Forbidden' })).toBeUndefined();
    expect(addonRefusalText(402, { error: '' })).toBeUndefined();
    expect(addonRefusalText(402, null)).toBeUndefined();
    expect(addonRefusalOf({ response: { status: 423, data: { error: 'Locked.' } } })).toBe(
      'Locked.',
    );
    expect(addonRefusalOf(new Error('Request failed with status code 500'))).toBeUndefined();
    expect(addonRefusalOf(null)).toBeUndefined();
  });

  it('reads the reason of an upload refused over an event stream', () => {
    const failed = (code: number) => ({ code, response: { data: { message: 'Lab A: no room.' } } });
    expect(addonRefusalOf(failed(423))).toBe('Lab A: no room.');
    expect(addonRefusalOf(failed(413))).toBeUndefined();
  });
});
