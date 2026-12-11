import React, { useEffect, useState } from 'react';
import { request } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

interface LastVersion {
  url: string;
  takenAt: string;
}

/**
 * The report's last rendered version while no session runs: OmicsBase copies the site from the
 * session when it is stopped and while it runs. Nothing shows for a report never rendered.
 */
export default function LastVersionFrame({ reportId }: { reportId: string }) {
  const localize = useLocalize();
  const [last, setLast] = useState<LastVersion | null>(null);

  useEffect(() => {
    let current = true;
    (request.get(`/api/reports/project/${encodeURIComponent(reportId)}/last`) as Promise<{
      snapshot: LastVersion | null;
    }>)
      .then((res) => current && setLast(res.snapshot))
      .catch(() => current && setLast(null));
    return () => {
      current = false;
    };
  }, [reportId]);

  if (!last) {
    return null;
  }
  return (
    <div className="border-border-light flex min-h-0 flex-1 flex-col border-t">
      <p className="text-text-secondary px-4 py-2 text-xs">
        {localize('com_report_last_version', { 0: new Date(last.takenAt).toLocaleString() })}
      </p>
      <iframe
        src={last.url}
        title={localize('com_report_last_version_title')}
        className="min-h-0 w-full flex-1 border-none bg-white"
      />
    </div>
  );
}
