import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@librechat/client';
import { Laptop, Server } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import type { SessionView } from './RoihuSessionCard';
import type { TranslationKeys } from '~/hooks';
import { useProjectQuery } from '~/data-provider/Projects/queries';
import { useLocalize } from '~/hooks';

const POLL_MS = 30_000;

const STATE_KEY: Partial<Record<SessionView['state'], TranslationKeys>> = {
  preparing: 'com_roihu_list_preparing',
  queued: 'com_roihu_list_queued',
  starting: 'com_roihu_list_starting',
  linking: 'com_roihu_list_starting',
  running: 'com_roihu_list_running',
  offline: 'com_roihu_list_offline',
  unknown: 'com_roihu_list_unknown',
};

const clock = (t: number) =>
  new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function ReportName({ id }: { id: string }) {
  const { data } = useProjectQuery(id);
  return <>{data?.name || id}</>;
}

/**
 * All of the user's Reports sessions, in every report's Workspace, as CSC lists a user's
 * interactive sessions: each report's own Roihu job, a session from before per-report sessions
 * and a machine of the user's own. Shown once there is a session other than this report's.
 */
export default function RoihuSessionList({ reportId }: { reportId: string }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [stopping, setStopping] = useState('');

  const refresh = useCallback(async () => {
    try {
      const data = await request.get<{ sessions?: SessionView[] }>('/api/roihu/sessions');
      setSessions(data?.sessions ?? []);
    } catch {
      /* The session card above states errors; the list just stays as it was. */
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  if (!sessions.some((s) => s.report !== reportId)) {
    return null;
  }
  const ordered = [
    ...sessions.filter((s) => s.report === reportId),
    ...sessions.filter((s) => s.report !== reportId),
  ];

  /** A machine by its name, a report's session by the report's name. */
  const sessionName = (s: SessionView): React.ReactNode => {
    if (s.machine != null) {
      return s.machine;
    }
    if (s.report) {
      return <ReportName id={s.report} />;
    }
    return localize('com_roihu_list_shared');
  };

  /** A Roihu job's files stay in its CSC project; a session container's stay on this server. */
  const stop = async (report: string, roihu: boolean) => {
    const question = roihu ? 'com_roihu_stop_confirm' : 'com_roihu_containers_stop_confirm';
    if (!window.confirm(localize(question))) {
      return;
    }
    setStopping(report);
    try {
      await request.delete(`/api/roihu/session?report=${encodeURIComponent(report)}`);
    } finally {
      setStopping('');
      refresh();
    }
  };

  return (
    <section
      aria-label={localize('com_roihu_list_title')}
      className="border-border-light border-b px-4 py-2 text-sm"
    >
      <h3 className="text-text-secondary mb-1 text-xs font-medium">
        {localize('com_roihu_list_title')}
      </h3>
      <ul className="flex flex-col gap-1">
        {ordered.map((s) => {
          const own = s.report === reportId;
          const Icon = s.machine != null ? Laptop : Server;
          const details = [
            localize(STATE_KEY[s.state] ?? 'com_roihu_list_unknown'),
            s.project
              ? localize('com_roihu_bar_details', {
                  0: s.project,
                  1: String(s.cores ?? ''),
                  2: String(s.memory ?? ''),
                })
              : '',
            s.endsAt ? localize('com_roihu_bar_until', { 0: clock(s.endsAt) }) : '',
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <li
              key={s.report ?? s.machine ?? 'shared'}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Icon className="text-text-secondary h-4 w-4 shrink-0" aria-hidden={true} />
                <span className="truncate font-medium">{sessionName(s)}</span>
                {own && (
                  <span className="text-text-secondary">({localize('com_roihu_list_this')})</span>
                )}
                <span className="text-text-secondary">{details}</span>
              </span>
              {!own && s.report && (
                <span className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => navigate(`/projects/${s.report}?tab=workspace`)}
                  >
                    {localize('com_roihu_list_open')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={stopping === s.report}
                    onClick={() => stop(s.report as string, s.project != null)}
                  >
                    {localize('com_roihu_list_stop')}
                  </Button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
