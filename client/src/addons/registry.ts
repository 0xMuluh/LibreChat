import { useSyncExternalStore } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';

/** What a note header slot receives: the saved note that is open, and whether it is the user's. */
export interface AddonNoteHeaderProps {
  conversationId: string;
  isOwner: boolean;
}

export interface AddonNoteHeader {
  addon: string;
  Component: ComponentType<AddonNoteHeaderProps>;
}

/** What a report header slot receives: the project whose report is open. */
export interface AddonReportHeaderProps {
  projectId: string;
}

export interface AddonReportHeader {
  addon: string;
  Component: ComponentType<AddonReportHeaderProps>;
}

/** A link in the sidebar's link list; `Component` is its panel, or its page in the workspace. */
export interface AddonSidebarLink {
  addon: string;
  id: string;
  title: string;
  icon: LucideIcon;
  Component: ComponentType;
}

/** A tab of the Settings dialog. */
export interface AddonSettingsTab {
  addon: string;
  id: string;
  title: string;
  icon: LucideIcon;
  Component: ComponentType;
}

export interface AddonSlots {
  noteHeaders: AddonNoteHeader[];
  reportHeaders: AddonReportHeader[];
  sidebarLinks: AddonSidebarLink[];
  settingsTabs: AddonSettingsTab[];
}

const empty: AddonSlots = {
  noteHeaders: [],
  reportHeaders: [],
  sidebarLinks: [],
  settingsTabs: [],
};
let slots: AddonSlots = empty;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = () => slots;

/** Adds what one add-on registered, all at once, so a failed add-on leaves nothing behind. */
export function addAddonSlots(added: AddonSlots): void {
  slots = {
    noteHeaders: [...slots.noteHeaders, ...added.noteHeaders],
    reportHeaders: [...slots.reportHeaders, ...added.reportHeaders],
    sidebarLinks: [...slots.sidebarLinks, ...added.sidebarLinks],
    settingsTabs: [...slots.settingsTabs, ...added.settingsTabs],
  };
  listeners.forEach((listener) => listener());
}

/** Empties every slot, as after a sign-out. */
export function resetAddonSlots(): void {
  slots = empty;
  listeners.forEach((listener) => listener());
}

/** The slots the loaded add-ons filled; empty until their modules have registered. */
export function useAddonSlots(): AddonSlots {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
