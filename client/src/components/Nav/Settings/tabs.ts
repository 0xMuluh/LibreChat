import { createElement, useMemo } from 'react';
import type { AddonSettingsTab } from '~/addons/registry';
import type { TabMeta, SettingsTab } from './types';
import { useAddonSlots } from '~/addons/registry';
import { AddonBoundary } from '~/addons/slots';
import { TABS } from './types';

const addonTabs = new WeakMap<AddonSettingsTab, TabMeta>();

/** An add-on's tab, made once; its title is its own text, which `localize` returns as it is. */
function toTabMeta(tab: AddonSettingsTab): TabMeta {
  const made = addonTabs.get(tab);
  if (made) {
    return made;
  }
  const Component = () =>
    createElement(AddonBoundary, { addon: tab.addon }, createElement(tab.Component));
  const meta: TabMeta = {
    id: `addon-${tab.id}` as SettingsTab,
    labelKey: tab.title as TabMeta['labelKey'],
    icon: createElement(tab.icon, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [],
    Component,
  };
  addonTabs.set(tab, meta);
  return meta;
}

/** The app's Settings tabs, then the tabs of the loaded add-ons (OmicsBase). */
export function useSettingsTabs(): TabMeta[] {
  const { settingsTabs } = useAddonSlots();
  return useMemo(
    () => (settingsTabs.length === 0 ? TABS : [...TABS, ...settingsTabs.map(toTabMeta)]),
    [settingsTabs],
  );
}
