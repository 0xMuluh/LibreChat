import React from 'react';
import { request } from 'librechat-data-provider';
import {
  Lock,
  Wallet,
  History,
  FileText,
  ShieldCheck,
  CircleAlert,
  CircleCheck,
  ClipboardCheck,
} from 'lucide-react';
import {
  Input,
  Label,
  Button,
  Spinner,
  Textarea,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
} from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';
import type { AddonNoteHeaderProps, AddonReportHeaderProps, AddonSlots } from './registry';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';

/** The host version a browser module is written against. */
export const ADDON_HOST_VERSION = 1;

export type ToastStatus = 'success' | 'error' | 'warning' | 'info';

/** Renders markdown as the app's notes render table previews. */
function Markdown({ content }: { content: string }) {
  return React.createElement(MarkdownLite, { content, codeExecution: false });
}

const ui = {
  Button,
  Input,
  Label,
  Textarea,
  Spinner,
  Markdown,
  OGDialog,
  OGDialogClose,
  OGDialogContent,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogTitle,
};

const icons = {
  ClipboardCheck,
  CircleAlert,
  CircleCheck,
  FileText,
  History,
  Lock,
  ShieldCheck,
  Wallet,
};

interface SlotOptions {
  id: string;
  title: string;
  icon?: LucideIcon;
  Component: ComponentType;
}

/** The `host` a browser module's `register(host)` receives (docs: add-on screens). */
export interface AddonHost {
  version: number;
  name: string;
  capabilities: string[];
  user: { id: string; name: string; role: string };
  React: typeof React;
  ui: typeof ui;
  icons: typeof icons;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  toast(message: string, status?: ToastStatus): void;
  addNoteHeader(Component: ComponentType<AddonNoteHeaderProps>): void;
  addReportHeader(Component: ComponentType<AddonReportHeaderProps>): void;
  addSidebarLink(options: SlotOptions): void;
  addSettingsTab(options: SlotOptions): void;
}

export interface HostOptions {
  name: string;
  capabilities: string[];
  user: { id: string; name: string; role: string };
  toast: (message: string, status?: ToastStatus) => void;
}

/** A path without a leading slash is relative to the add-on's routes. */
export function addonUrl(name: string, path: string): string {
  return path.startsWith('/') ? path : `/api/addons/${name}/${path}`;
}

function assertComponent(kind: string, Component: unknown) {
  if (typeof Component !== 'function' && typeof Component !== 'object') {
    throw new Error(`${kind} needs a Component`);
  }
}

function slot(name: string, kind: string, options: SlotOptions) {
  if (!options || typeof options.id !== 'string' || typeof options.title !== 'string') {
    throw new Error(`${kind} needs an id and a title`);
  }
  assertComponent(kind, options.Component);
  return {
    addon: name,
    id: `${name}-${options.id}`,
    title: options.title,
    icon: options.icon ?? icons.FileText,
    Component: options.Component,
  };
}

/**
 * The host for one add-on, and the slots it filled. The slots are added to the app only after
 * the module's `register` has finished, so a module that fails leaves nothing behind.
 */
export function createHost(options: HostOptions): { host: AddonHost; slots: AddonSlots } {
  const { name } = options;
  const slots: AddonSlots = {
    noteHeaders: [],
    reportHeaders: [],
    sidebarLinks: [],
    settingsTabs: [],
  };
  const host: AddonHost = {
    version: ADDON_HOST_VERSION,
    name,
    capabilities: [...options.capabilities],
    user: { ...options.user },
    React,
    ui,
    icons,
    fetch: (path, init) => request.authenticatedFetch(addonUrl(name, path), init),
    toast: options.toast,
    addNoteHeader(Component) {
      assertComponent('addNoteHeader', Component);
      slots.noteHeaders.push({ addon: name, Component });
    },
    addReportHeader(Component) {
      assertComponent('addReportHeader', Component);
      slots.reportHeaders.push({ addon: name, Component });
    },
    addSidebarLink(link) {
      slots.sidebarLinks.push(slot(name, 'addSidebarLink', link));
    },
    addSettingsTab(tab) {
      slots.settingsTabs.push(slot(name, 'addSettingsTab', tab));
    },
  };
  return { host, slots };
}
