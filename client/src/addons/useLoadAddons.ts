import { useEffect } from 'react';
import { useToastContext } from '@librechat/client';
import type { ToastStatus } from './host';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import { resetAddonSlots } from './registry';
import { loadAddonModules } from './loader';

/** The user and add-on list the slots were last loaded for. */
let loadedFor: string | null = null;

/**
 * Loads the browser modules of the add-ons the startup config lists, once per user and list.
 * Mounted once, in the signed-in layout.
 */
export default function useLoadAddons(): void {
  const { data: startupConfig } = useGetStartupConfig();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const addons = startupConfig?.addons;
  const userId = user?.id;

  useEffect(() => {
    if (!userId || !addons?.length) {
      return;
    }
    const key = JSON.stringify([userId, addons]);
    if (key === loadedFor) {
      return;
    }
    if (loadedFor != null) {
      resetAddonSlots();
    }
    loadedFor = key;
    void loadAddonModules(addons, {
      user: { id: userId, name: user?.name ?? user?.username ?? '', role: user?.role ?? '' },
      toast: (message: string, status?: ToastStatus) => showToast({ message, status }),
    });
    // The user's name and role travel with the id; the toast is the provider's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, addons]);
}
