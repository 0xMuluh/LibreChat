import { useEffect, useState } from 'react';
import { Spinner } from '@librechat/client';
import { request } from 'librechat-data-provider';
import { useParams, useSearchParams } from 'react-router-dom';
import { useLocalize } from '~/hooks';

/**
 * A private published report sends visitors here. Signed in (the route asks for it), they get a
 * pass for that report if their account may see it, and go on to the page they asked for.
 */
export default function ReportOpen() {
  const localize = useLocalize();
  const { name = '' } = useParams();
  const [params] = useSearchParams();
  const [problem, setProblem] = useState<{ title: string; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const next = (params.get('next') || '').replace(/^\/+/, '');
    const safeNext = next.split('/').some((part) => part === '..') ? '' : next;
    (async () => {
      try {
        const { url }: { url: string } = await request.post(
          `/api/reports/pass/${encodeURIComponent(name)}`,
          {},
        );
        if (!cancelled) {
          window.location.replace(`${url}${safeNext}`);
        }
      } catch (error) {
        const res = (error as { response?: { status?: number; data?: { owner?: string } } })
          ?.response;
        if (cancelled) {
          return;
        }
        if (res?.status === 403) {
          setProblem({
            title: localize('com_report_open_no_access'),
            text: res.data?.owner
              ? localize('com_report_open_no_access_owner', { 0: res.data.owner })
              : localize('com_report_open_no_access_text'),
          });
        } else {
          setProblem({
            title: localize('com_report_open_not_found'),
            text: localize('com_report_open_not_found_text'),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [name, params, localize]);

  return (
    <main className="text-text-primary flex h-full w-full items-center justify-center p-6">
      {problem ? (
        <div className="max-w-md">
          <h1 className="mb-2 text-xl font-semibold">{problem.title}</h1>
          <p className="text-text-secondary">{problem.text}</p>
        </div>
      ) : (
        <div role="status" className="text-text-secondary flex items-center gap-2">
          <Spinner className="h-4 w-4" />
          {localize('com_report_open_checking')}
        </div>
      )}
    </main>
  );
}
