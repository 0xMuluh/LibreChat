import React from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import type { AddonNoteHeaderProps, AddonReportHeaderProps } from './registry';
import { useAddonSlots } from './registry';

/** Keeps an add-on's screen from taking the app down with it: a crash renders nothing. */
export class AddonBoundary extends React.Component<
  { addon: string; children?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[addons] A screen of ${this.props.addon} failed`, error, info.componentStack);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** The add-ons' parts of the note header, for the saved note that is open. */
export function AddonNoteHeaders({ conversationId, isOwner }: AddonNoteHeaderProps) {
  const { noteHeaders } = useAddonSlots();
  return (
    <>
      {noteHeaders.map(({ addon, Component }) => (
        <AddonBoundary key={`${addon}:${conversationId}`} addon={addon}>
          <Component conversationId={conversationId} isOwner={isOwner} />
        </AddonBoundary>
      ))}
    </>
  );
}

/** The add-ons' parts of the report header, before its publish button. */
export function AddonReportHeaders({ projectId }: AddonReportHeaderProps) {
  const { reportHeaders } = useAddonSlots();
  return (
    <>
      {reportHeaders.map(({ addon, Component }) => (
        <AddonBoundary key={`${addon}:${projectId}`} addon={addon}>
          <Component projectId={projectId} />
        </AddonBoundary>
      ))}
    </>
  );
}
