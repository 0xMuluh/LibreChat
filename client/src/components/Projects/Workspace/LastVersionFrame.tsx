import React, { useEffect, useState } from 'react';
import { request } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

interface LastVersion {
  url: string;
  takenAt: string;
}

/**
 * The report preview while no session runs: the report's last rendered version, which OmicsBase
 * copies from the session when it is stopped and while it runs.
 */
export default function LastVersionFrame({ reportId }: { reportId: string }) {
  const localize = useLocalize();
  /** undefined while loading, null when the report has no saved version. */
  const [last, setLast] = useState<LastVersion | null | undefined>(undefined);

  useEffect(() => {
    let current = true;
    const load = async () => {
      const url = `/api/reports/project/${encodeURIComponent(reportId)}/last`;
      try {
        const res = (await request.get(url)) as { snapshot: LastVersion | null };
        if (current) {
          setLast(res.snapshot);
        }
      } catch {
        if (current) {
          setLast(null);
        }
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [reportId]);

  if (last === undefined) {
    return null;
  }
  if (last === null) {
    return (
      <p className="text-text-secondary flex flex-1 items-center justify-center p-6 text-sm">
        {localize('com_report_last_version_none')}
      </p>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="text-text-secondary px-4 py-1.5 text-xs">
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
