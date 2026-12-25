import { useCallback, useEffect, useMemo, useState } from 'react';
import { Share } from 'lucide-react';
import { request } from 'librechat-data-provider';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  Spinner,
  TooltipAnchor,
} from '@librechat/client';
import { useLocalize } from '~/hooks';

type Visibility = 'public' | 'private';

interface Publication {
  name: string;
  url: string;
  visibility: Visibility;
  emails: string[];
  signedIn: boolean;
  indexable: boolean;
  bytes: number;
  files: number;
  excluded: string[];
  publishedAt: string | null;
  unpublishedAt: string | null;
  live: boolean;
}

interface SiteFile {
  path: string;
  bytes: number;
  kind: 'web' | 'data';
}

interface PublishButtonProps {
  projectId: string;
  openhandsBaseUrl: string;
  workspaceAuthorized: boolean;
  hasSite: boolean;
}

function size(bytes: number) {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  if (bytes < 1024 ** 3) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function message(error: unknown, fallback: string) {
  const data = (error as { response?: { data?: { message?: string } } })?.response?.data;
  return data?.message || (error instanceof Error && error.message) || fallback;
}

/**
 * Publish the report's rendered site at /r/<name>/: the site is taken from the Reports session
 * and copied to OmicsBase, which serves it without the session. Hidden where publishing is not
 * set up.
 */
export default function PublishButton({
  projectId,
  openhandsBaseUrl,
  workspaceAuthorized,
  hasSite,
}: PublishButtonProps) {
  const localize = useLocalize();
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [publication, setPublication] = useState<Publication | null>(null);
  const [maxBytes, setMaxBytes] = useState(0);
  const [files, setFiles] = useState<SiteFile[] | null>(null);
  const [included, setIncluded] = useState<Set<string>>(new Set());
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [emails, setEmails] = useState('');
  const [signedIn, setSignedIn] = useState(false);
  const [indexable, setIndexable] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const status: { publication: Publication | null; maxBytes: number } = await request.get(
        `/api/reports/project/${encodeURIComponent(projectId)}`,
      );
      setAvailable(true);
      setMaxBytes(status.maxBytes);
      setPublication(status.publication);
      return status.publication;
    } catch {
      setAvailable(false);
      return null;
    }
  }, [projectId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const openDialog = async () => {
    setError(null);
    setCopied(false);
    setFiles(null);
    setOpen(true);
    const current = await loadStatus();
    setVisibility(current?.visibility ?? 'private');
    setEmails((current?.emails ?? []).join('\n'));
    setSignedIn(current?.signedIn ?? false);
    setIndexable(current?.indexable ?? false);
    try {
      const res = await fetch(
        `${openhandsBaseUrl}/api/omicsbase/report/${encodeURIComponent(projectId)}/publish-files`,
        { credentials: 'include' },
      );
      if (!res.ok) {
        throw new Error(localize('com_report_publish_render_first'));
      }
      const listing: { files: SiteFile[] } = await res.json();
      setFiles(listing.files);
      // Data files start unticked every time, so a table added since the last publish is
      // never published without the author choosing it.
      setIncluded(new Set(listing.files.filter((f) => f.kind === 'web').map((f) => f.path)));
    } catch (e) {
      setError(message(e, localize('com_report_publish_render_first')));
    }
  };

  const dataFiles = useMemo(() => (files ?? []).filter((f) => f.kind === 'data'), [files]);
  const webFiles = useMemo(() => (files ?? []).filter((f) => f.kind === 'web'), [files]);
  const chosenBytes = useMemo(
    () => (files ?? []).filter((f) => included.has(f.path)).reduce((n, f) => n + f.bytes, 0),
    [files, included],
  );
  const tooBig = maxBytes > 0 && chosenBytes > maxBytes;
  /** Reports are served at the root of the host, outside the app's own path. */
  const address = publication ? new URL(publication.url, window.location.origin).href : '';

  const saveSettings = async () =>
    (await request.put(`/api/reports/project/${encodeURIComponent(projectId)}`, {
      visibility,
      emails: emails.split(/[\s,;]+/).filter(Boolean),
      signedIn,
      indexable,
    })) as Publication;

  const publish = async () => {
    if (!files) {
      return;
    }
    setError(null);
    try {
      setBusy(localize('com_report_publish_saving'));
      setPublication(await saveSettings());
      setBusy(localize('com_report_publish_copying'));
      const excluded = files.filter((f) => !included.has(f.path)).map((f) => f.path);
      const zipRes = await fetch(
        `${openhandsBaseUrl}/api/omicsbase/report/${encodeURIComponent(projectId)}/archive`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ exclude: excluded }),
        },
      );
      if (!zipRes.ok) {
        throw new Error(localize('com_report_publish_copy_failed'));
      }
      const zip = await zipRes.blob();
      const form = new FormData();
      form.append('excluded', JSON.stringify(excluded));
      form.append('site', zip, 'site.zip');
      setBusy(localize('com_report_publish_uploading', { 0: '0' }));
      const result = (await request.postMultiPart(
        `/api/reports/project/${encodeURIComponent(projectId)}/site`,
        form,
        {
          onUploadProgress: (event) => {
            if (event.total) {
              const pct = String(Math.round((event.loaded / event.total) * 100));
              setBusy(localize('com_report_publish_uploading', { 0: pct }));
            }
          },
        },
      )) as Publication;
      setPublication(result);
    } catch (e) {
      setError(message(e, localize('com_report_publish_failed')));
    } finally {
      setBusy(null);
    }
  };

  const saveOnly = async () => {
    setError(null);
    try {
      setBusy(localize('com_report_publish_saving'));
      setPublication(await saveSettings());
    } catch (e) {
      setError(message(e, localize('com_report_publish_failed')));
    } finally {
      setBusy(null);
    }
  };

  const unpublish = async () => {
    setError(null);
    try {
      setBusy(localize('com_report_publish_unpublishing'));
      setPublication(await request.delete(`/api/reports/project/${encodeURIComponent(projectId)}`));
    } catch (e) {
      setError(message(e, localize('com_report_publish_failed')));
    } finally {
      setBusy(null);
    }
  };

  if (!available) {
    return null;
  }

  let publishLabel:
    | 'com_report_publish_again'
    | 'com_report_publish_publicly'
    | 'com_report_publish' = 'com_report_publish';
  if (publication?.live) {
    publishLabel = 'com_report_publish_again';
  } else if (visibility === 'public') {
    publishLabel = 'com_report_publish_publicly';
  }

  const toggle = (file: string) =>
    setIncluded((prev) => {
      const next = new Set(prev);
      if (next.has(file)) {
        next.delete(file);
      } else {
        next.add(file);
      }
      return next;
    });

  return (
    <>
      <TooltipAnchor
        description={
          publication?.live
            ? localize('com_report_publish_published_tooltip')
            : localize('com_report_publish')
        }
        render={
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={openDialog}
            disabled={!workspaceAuthorized || !hasSite}
            className="h-7 w-7"
            aria-label={localize('com_report_publish')}
          >
            <Share className={publication?.live ? 'text-status-success h-3 w-3' : 'h-3 w-3'} />
          </Button>
        }
      />
      <OGDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <OGDialogContent className="w-11/12 max-w-lg" showCloseButton={!busy}>
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_report_publish_title')}</OGDialogTitle>
          </OGDialogHeader>
          <div className="text-text-primary flex max-h-[70vh] flex-col gap-4 overflow-y-auto text-sm">
            {publication?.live && (
              <div className="border-border-light bg-surface-secondary rounded-lg border p-3">
                <div className="mb-1 font-medium">{localize('com_report_publish_live_at')}</div>
                <div className="flex items-center gap-2">
                  <a
                    href={publication.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-text-primary min-w-0 flex-1 truncate underline"
                  >
                    {address}
                  </a>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      void navigator.clipboard.writeText(address);
                      setCopied(true);
                    }}
                  >
                    {copied
                      ? localize('com_report_publish_copied')
                      : localize('com_report_publish_copy')}
                  </Button>
                </div>
                {publication.publishedAt && (
                  <div className="text-text-secondary mt-1 text-xs">
                    {localize('com_report_publish_published_on', {
                      0: new Date(publication.publishedAt).toLocaleString(),
                      1: size(publication.bytes),
                    })}
                  </div>
                )}
              </div>
            )}

            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 font-medium">{localize('com_report_publish_who')}</legend>
              <label className="flex items-start gap-2">
                <input
                  type="radio"
                  name="visibility"
                  checked={visibility === 'private'}
                  onChange={() => setVisibility('private')}
                  className="mt-1"
                />
                <span>
                  {localize('com_report_publish_private')}
                  <span className="text-text-secondary block text-xs">
                    {localize('com_report_publish_private_hint')}
                  </span>
                </span>
              </label>
              {visibility === 'private' && (
                <div className="ml-6 flex flex-col gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-text-secondary text-xs">
                      {localize('com_report_publish_emails')}
                    </span>
                    <textarea
                      value={emails}
                      onChange={(e) => setEmails(e.target.value)}
                      rows={3}
                      className="border-border-medium bg-surface-primary rounded-md border p-2 text-sm"
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={signedIn}
                      onChange={(e) => setSignedIn(e.target.checked)}
                    />
                    {localize('com_report_publish_signed_in')}
                  </label>
                </div>
              )}
              <label className="flex items-start gap-2">
                <input
                  type="radio"
                  name="visibility"
                  checked={visibility === 'public'}
                  onChange={() => setVisibility('public')}
                  className="mt-1"
                />
                <span>{localize('com_report_publish_public')}</span>
              </label>
              {visibility === 'public' && (
                <label className="ml-6 flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={indexable}
                    onChange={(e) => setIndexable(e.target.checked)}
                  />
                  {localize('com_report_publish_indexable')}
                </label>
              )}
            </fieldset>

            <div className="flex flex-col gap-2">
              <div className="font-medium">{localize('com_report_publish_files')}</div>
              {!files && !error && <Spinner className="h-4 w-4" />}
              {files && (
                <>
                  <div className="text-text-secondary">
                    {localize('com_report_publish_web_files', {
                      0: String(webFiles.length),
                      1: size(webFiles.reduce((n, f) => n + f.bytes, 0)),
                    })}
                  </div>
                  {dataFiles.length > 0 && (
                    <div className="flex flex-col gap-1">
                      <div className="text-text-secondary text-xs">
                        {localize('com_report_publish_data_files')}
                      </div>
                      <div className="border-border-light max-h-40 overflow-y-auto rounded-md border p-2">
                        {dataFiles.map((f) => (
                          <label key={f.path} className="flex items-center gap-2 py-0.5">
                            <input
                              type="checkbox"
                              checked={included.has(f.path)}
                              onChange={() => toggle(f.path)}
                            />
                            <span className="min-w-0 flex-1 truncate font-mono text-xs">
                              {f.path}
                            </span>
                            <span className="text-text-secondary text-xs">{size(f.bytes)}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                  {tooBig && (
                    <div className="text-status-error">
                      {localize('com_report_publish_too_big', {
                        0: size(chosenBytes),
                        1: size(maxBytes),
                      })}
                    </div>
                  )}
                </>
              )}
            </div>

            <p className="text-text-secondary text-xs">{localize('com_report_publish_notice')}</p>

            {error && (
              <div role="alert" className="text-status-error">
                {error}
              </div>
            )}
            {busy && (
              <div role="status" className="text-text-secondary flex items-center gap-2">
                <Spinner className="h-3 w-3" />
                {busy}
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              {publication?.live && (
                <Button type="button" variant="outline" onClick={unpublish} disabled={!!busy}>
                  {localize('com_report_publish_unpublish')}
                </Button>
              )}
              {publication?.live && (
                <Button type="button" variant="outline" onClick={saveOnly} disabled={!!busy}>
                  {localize('com_report_publish_save_access')}
                </Button>
              )}
              <Button
                type="button"
                variant="submit"
                onClick={publish}
                disabled={!!busy || !files || tooBig}
              >
                {localize(publishLabel)}
              </Button>
            </div>
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
