import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { request } from 'librechat-data-provider';
import { Copy, Clock, Laptop, Server, Square, Loader2, RotateCw, CircleCheck } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import HelixBackground from '~/components/HelixBackground';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

type SessionState =
  | 'none'
  | 'preparing'
  | 'queued'
  | 'starting'
  | 'running'
  | 'ended'
  | 'unknown'
  | 'offline'
  | 'linking';

export interface SessionView {
  state: SessionState;
  /** The report a Roihu session serves; absent for the user's own machine and for a session
   *  from before per-report sessions, which serve every report. */
  report?: string;
  project?: string;
  cores?: number;
  memory?: number;
  endsAt?: number;
  message?: string;
  /** The user's own machine, for an attached session. */
  machine?: string;
  /** Unix times: the launch, and the CSC token's expiry when the token states it. */
  launchedAt?: number;
  tokenExpires?: number;
  /** While queued: since when, Slurm's reason in its own words, and the start it expects. */
  queuedAt?: number;
  pendingReason?: string;
  expectedStart?: number;
}

/**
 * How to attach a machine: with the relay, a one-time code and the command that uses it; in a
 * local install, the command that makes the machine print a pairing string to paste here.
 */
interface Pairing {
  command: string;
  code?: string;
  expires?: number;
  /** The server's clock when it answered, to count down to `expires` on this browser's clock. */
  now?: number;
  image?: string;
}

/** Where the session's open page was served, so a disconnect can undo it there. */
const OPEN_ORIGIN_KEY = 'omicsbase_reports_open_origin';

type Field = 'project' | 'cores' | 'memory' | 'hours' | 'token';
const FIELDS: Field[] = ['project', 'cores', 'memory', 'hours', 'token'];

const whole = (v: string, lo: number, hi: number) => /^\d+$/.test(v) && +v >= lo && +v <= hi;
const VALID: Record<Field, (v: string) => boolean> = {
  project: (v) => /^project_\d{7}$/.test(v.trim()),
  cores: (v) => whole(v, 1, 32),
  memory: (v) => whole(v, 2, 64),
  hours: (v) => whole(v, 1, 36),
  token: (v) => v.trim().length > 0,
};
const ERROR_KEY: Record<Field, TranslationKeys> = {
  project: 'com_roihu_err_project',
  cores: 'com_roihu_err_cores',
  memory: 'com_roihu_err_memory',
  hours: 'com_roihu_err_hours',
  token: 'com_roihu_err_token',
};

/** The card's heading: Reports on Roihu, on the user's own computer, or in a container here. */
const HEADINGS = {
  roihu: { title: 'com_roihu_title', intro: 'com_roihu_intro' },
  local: { title: 'com_roihu_local_title', intro: 'com_roihu_local_intro' },
  containers: { title: 'com_roihu_containers_title', intro: 'com_roihu_containers_intro' },
} as const;

const ACTIVE: SessionState[] = [
  'preparing',
  'queued',
  'starting',
  'running',
  'unknown',
  'offline',
  'linking',
];
const POLL_MS = 10_000;
/** While a pairing command is shown, so the page notices the machine soon after it connects. */
const PAIRING_POLL_MS = 5_000;
/** How long the hidden open page may take to report back. */
const CONNECT_MS = 30_000;

/** A Unix time as the user's local clock time. */
const clock = (t: number) =>
  new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Time of day, with the date when it is not today (a CSC token runs for 24 hours). */
const clockOrDate = (t: number) => {
  const d = new Date(t * 1000);
  return d.toDateString() === new Date().toDateString()
    ? clock(t)
    : d.toLocaleString([], {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
};

/** Seconds as m:ss. */
const minutes = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** How often the time waited in the queue is brought up to date. */
const WAITED_MS = 15_000;

const JOB_LIMIT_REASONS = [
  'QOSMaxJobsPerUserLimit',
  'QOSMaxSubmitJobPerUserLimit',
  'AssocMaxJobsLimit',
];

/** Plain words for Slurm's reason for a pending job, or null for one this card does not know. */
function reasonKey(reason: string): TranslationKeys | null {
  if (reason === 'Priority' || reason === 'Resources') {
    return 'com_roihu_queued_reason_node';
  }
  if (JOB_LIMIT_REASONS.includes(reason)) {
    return 'com_roihu_queued_reason_job_limit';
  }
  if (/^(Assoc|QOS)GrpBillingMinutes$/.test(reason)) {
    return 'com_roihu_queued_reason_billing';
  }
  // Slurm may add the nodes or the reservation after a comma.
  if (reason.startsWith('ReqNodeNotAvail')) {
    return 'com_roihu_queued_reason_maintenance';
  }
  if (reason === 'Dependency') {
    return 'com_roihu_queued_reason_dependency';
  }
  return null;
}

/** The server's error text for the user, if any. */
function serverError(e: unknown): string | undefined {
  return (e as { response?: { data?: { error?: string } } })?.response?.data?.error;
}

const inputClass =
  'w-full rounded-lg border border-border-medium bg-surface-primary px-3 py-2 text-sm text-text-primary ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-focus-control aria-[invalid=true]:border-destructive';

interface TextFieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label: string;
  hint?: React.ReactNode;
  error?: string;
  inputRef?: React.Ref<HTMLInputElement>;
}

function TextField({ id, label, hint, error, inputRef, ...input }: TextFieldProps) {
  return (
    <div className="mb-4">
      <label htmlFor={id} className="text-text-primary mb-1 block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        ref={inputRef}
        className={inputClass}
        aria-invalid={error ? 'true' : 'false'}
        aria-describedby={`${id}-hint ${id}-err`}
        {...input}
      />
      {hint != null && (
        <p id={`${id}-hint`} className="text-text-secondary mt-1 text-xs leading-relaxed">
          {hint}
        </p>
      )}
      <p id={`${id}-err`} className="text-text-destructive mt-1 text-xs" hidden={!error}>
        {error}
      </p>
    </div>
  );
}

interface StatusCardProps {
  icon: LucideIcon;
  spin?: boolean;
  title: string;
  body: string;
  children?: React.ReactNode;
}

function StatusCard({ icon: Icon, spin, title, body, children }: StatusCardProps) {
  return (
    <div className="border-border-light flex items-start gap-3 rounded-xl border p-4">
      <Icon
        className={cn('text-text-secondary mt-0.5 h-5 w-5 shrink-0', spin && 'animate-spin')}
        aria-hidden={true}
      />
      <div className="flex-1">
        <p className="text-text-primary text-sm font-medium">{title}</p>
        <p className="text-text-secondary mt-0.5 text-sm">{body}</p>
        {children}
      </div>
    </div>
  );
}

interface QueuedCardProps {
  session: SessionView;
  children?: React.ReactNode;
}

/** A job in Roihu's queue: how long it has waited, why, and when Slurm expects to start it. */
function QueuedCard({ session, children }: QueuedCardProps) {
  const localize = useLocalize();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() / 1000), WAITED_MS);
    return () => window.clearInterval(timer);
  }, []);

  const { queuedAt, pendingReason, expectedStart } = session;
  let title = localize('com_roihu_queued_title');
  if (queuedAt) {
    const minutes = Math.max(0, Math.floor((now - queuedAt) / 60));
    title = localize('com_roihu_queued_waited', { 0: String(minutes) });
    if (minutes < 1) {
      title = localize('com_roihu_queued_waited_short');
    } else if (minutes >= 60) {
      title = localize('com_roihu_queued_waited_hours', {
        0: String(Math.floor(minutes / 60)),
        1: String(minutes % 60),
      });
    }
  }
  const key = pendingReason ? reasonKey(pendingReason) : null;
  return (
    <StatusCard icon={Clock} title={title} body={localize(key ?? 'com_roihu_queued_body')}>
      {expectedStart != null && expectedStart > now && (
        <p className="text-text-secondary mt-0.5 text-sm">
          {localize('com_roihu_queued_expected', { 0: clock(expectedStart) })}
        </p>
      )}
      {pendingReason && !key && (
        <p className="text-text-secondary mt-0.5 text-xs">
          {localize('com_roihu_queued_slurm_says', { 0: pendingReason })}
        </p>
      )}
      {children}
    </StatusCard>
  );
}

interface RoihuSessionCardProps {
  /** The report whose Workspace this is: each report has a Roihu session of its own. */
  reportId: string;
  /** Whether this browser is connected to the running session, so the workspace can use it. */
  onConnectedChange: (connected: boolean) => void;
  /**
   * A local install, where Reports runs on this computer unless the user links a machine of
   * their own: the card is a bar above the local Reports while there is no session.
   */
  local?: boolean;
  /**
   * A server install where each report runs in a container of its own, started here: the
   * bar of a local install, with a button that starts this report's session.
   */
  containers?: boolean;
  /** Whether Reports goes to a session of the user's (null while unknown). */
  onSessionChange?: (active: boolean | null) => void;
}

/**
 * Reports on Roihu, or on the user's own computer: start the user's own Reports agent as a job
 * in their CSC project and follow it until it runs, or pair a machine of theirs with a one-time
 * command (it dials out to OmicsBase and stays paired until disconnected). A running session is connected in a hidden frame (its one-time
 * open link sets the routing cookie for openhands.omicsbase.utu.fi); the card then shrinks to
 * a bar above the workspace. Each report has a Roihu session of its own; a machine of the
 * user's own serves every report that has none.
 */
export default function RoihuSessionCard({
  reportId,
  onConnectedChange,
  local = false,
  containers = false,
  onSessionChange,
}: RoihuSessionCardProps) {
  const uid = useId();
  const localize = useLocalize();
  const [session, setSession] = useState<SessionView | null>(null);
  const [values, setValues] = useState<Record<Field, string>>({
    project: '',
    cores: '2',
    memory: '8',
    hours: '4',
    token: '',
  });
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const refs = useRef<Partial<Record<Field, HTMLInputElement | null>>>({});
  const [openUrl, setOpenUrl] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectFailed, setConnectFailed] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  /** The command last copied, and when the pairing code runs out on this browser's clock. */
  const [copied, setCopied] = useState('');
  const [deadline, setDeadline] = useState<number | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [linkText, setLinkText] = useState('');
  const [closeUrl, setCloseUrl] = useState<string | null>(null);

  const generic = localize('com_roihu_err_generic');
  const forReport = `?report=${encodeURIComponent(reportId)}`;

  const refresh = useCallback(async () => {
    try {
      setSession(await request.get<SessionView>(`/api/roihu/session${forReport}`));
    } catch (e) {
      setSession((s) => s ?? { state: 'none' });
      setNotice(serverError(e) ?? generic);
    }
  }, [generic, forReport]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!session || !ACTIVE.includes(session.state)) {
      return;
    }
    const every = session.state === 'linking' ? PAIRING_POLL_MS : POLL_MS;
    const timer = window.setInterval(refresh, every);
    return () => window.clearInterval(timer);
  }, [session, refresh]);

  // While the pairing command is shown, look for the machine more often; once it has
  // connected (or was paired and is offline), the session view takes over.
  useEffect(() => {
    if (!pairing) {
      return;
    }
    if (session && ACTIVE.includes(session.state)) {
      setPairing(null);
      return;
    }
    const timer = window.setInterval(refresh, PAIRING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [pairing, session, refresh]);

  useEffect(() => {
    if (!pairing || deadline == null) {
      setLeft(null);
      return;
    }
    const tick = () => setLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [pairing, deadline]);

  const running = session?.state === 'running';
  const attached = session?.machine != null;

  const connect = useCallback(async () => {
    setConnectFailed(false);
    try {
      const { url } = (await request.post(`/api/roihu/session/open${forReport}`)) as {
        url: string;
      };
      setOpenUrl(url);
    } catch (err) {
      setConnectFailed(true);
      setNotice(serverError(err) ?? generic);
    }
  }, [generic, forReport]);

  useEffect(() => {
    if (!running) {
      setConnected(false);
      setOpenUrl(null);
      return;
    }
    if (!connected && !openUrl && !connectFailed) {
      connect();
    }
  }, [running, connected, openUrl, connectFailed, connect]);

  useEffect(() => {
    if (!openUrl) {
      return;
    }
    const origin = new URL(openUrl).origin;
    const onMessage = (e: MessageEvent) => {
      if (e.origin === origin && e.data?.type === 'omicsbase:roihu-open') {
        localStorage.setItem(OPEN_ORIGIN_KEY, origin);
        setConnected(true);
        setOpenUrl(null);
      }
    };
    const timer = window.setTimeout(() => {
      setOpenUrl(null);
      setConnectFailed(true);
    }, CONNECT_MS);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timer);
    };
  }, [openUrl]);

  useEffect(() => {
    onConnectedChange(running && connected);
  }, [running, connected, onConnectedChange]);

  // After a disconnect the open page is undone (its route cookie and the session's backend in
  // the Reports page's settings) before the workspace goes back to the Reports on this computer.
  useEffect(() => {
    if (!closeUrl) {
      return;
    }
    const origin = new URL(closeUrl).origin;
    const onMessage = (e: MessageEvent) => {
      if (e.origin === origin && e.data?.type === 'omicsbase:roihu-closed') {
        setCloseUrl(null);
      }
    };
    const timer = window.setTimeout(() => setCloseUrl(null), CONNECT_MS);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timer);
    };
  }, [closeUrl]);

  useEffect(() => {
    onSessionChange?.(session === null ? null : ACTIVE.includes(session.state) || closeUrl != null);
  }, [session, closeUrl, onSessionChange]);

  const setField = (field: Field) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setValues((v) => ({ ...v, [field]: e.target.value }));
    setErrors((er) => ({ ...er, [field]: '' }));
  };

  const launch = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice('');
    const found: Partial<Record<Field, string>> = {};
    for (const f of FIELDS) {
      if (!VALID[f](values[f])) {
        found[f] = localize(ERROR_KEY[f]);
      }
    }
    setErrors(found);
    const first = FIELDS.find((f) => found[f]);
    if (first) {
      refs.current[first]?.focus();
      return;
    }
    setBusy(true);
    try {
      const view = (await request.post('/api/roihu/session', {
        report: reportId,
        project: values.project.trim(),
        cores: Number(values.cores),
        memory: Number(values.memory),
        hours: Number(values.hours),
        token: values.token.trim(),
      })) as SessionView;
      setValues((v) => ({ ...v, token: '' }));
      setSession(view);
    } catch (err) {
      setNotice(serverError(err) ?? generic);
    } finally {
      setBusy(false);
    }
  };

  /** This report's session container on a server install. */
  const start = async () => {
    setNotice('');
    setBusy(true);
    try {
      setSession((await request.post('/api/roihu/session', { report: reportId })) as SessionView);
    } catch (err) {
      setNotice(serverError(err) ?? generic);
    } finally {
      setBusy(false);
    }
  };

  const startPairing = async () => {
    setNotice('');
    setCopied('');
    setBusy(true);
    try {
      const next = (await request.post('/api/roihu/attach')) as Pairing;
      const ahead = next.expires == null ? null : next.expires - (next.now ?? Date.now() / 1000);
      setDeadline(ahead == null ? null : Date.now() + ahead * 1000);
      setPairing(next);
    } catch (err) {
      setNotice(serverError(err) ?? generic);
    } finally {
      setBusy(false);
    }
  };

  const submitLink = async () => {
    setNotice('');
    setBusy(true);
    try {
      setSession(
        (await request.post('/api/roihu/attach/link', { pairing: linkText.trim() })) as SessionView,
      );
      setPairing(null);
      setLinkText('');
    } catch (err) {
      setNotice(serverError(err) ?? generic);
    } finally {
      setBusy(false);
    }
  };

  const copyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(command);
    } catch {
      setCopied('');
    }
  };

  const stop = async () => {
    let question: TranslationKeys = 'com_roihu_stop_confirm';
    if (attached) {
      question = 'com_roihu_disconnect_confirm';
    } else if (containers) {
      question = 'com_roihu_containers_stop_confirm';
    }
    if (!window.confirm(localize(question))) {
      return;
    }
    setBusy(true);
    try {
      setSession(await request.delete<SessionView>(`/api/roihu/session${forReport}`));
      const origin = localStorage.getItem(OPEN_ORIGIN_KEY);
      if (origin) {
        setCloseUrl(`${origin}/roihu/close`);
      }
    } catch (err) {
      setNotice(serverError(err) ?? generic);
    } finally {
      setBusy(false);
    }
  };

  const until = session?.endsAt ? clock(session.endsAt) : '';
  let token = '';
  if (session?.tokenExpires) {
    token = localize('com_roihu_bar_token_until', { 0: clockOrDate(session.tokenExpires) });
  } else if (session?.launchedAt) {
    token = localize('com_roihu_bar_launched', { 0: clock(session.launchedAt) });
  }
  const active = session != null && ACTIVE.includes(session.state);
  let heading: (typeof HEADINGS)[keyof typeof HEADINGS] = HEADINGS.roihu;
  if (containers && !attached) {
    heading = HEADINGS.containers;
  } else if (local || containers) {
    heading = HEADINGS.local;
  }
  const stopButton = (
    <Button type="button" variant="outline" size="sm" onClick={stop} disabled={busy}>
      <Square className="h-3.5 w-3.5" aria-hidden={true} />
      {localize(attached ? 'com_roihu_disconnect' : 'com_roihu_stop')}
    </Button>
  );

  let status: React.ReactNode = null;
  if (session === null) {
    status = <p className="text-text-secondary text-sm">{localize('com_roihu_checking')}</p>;
  } else if (session.state === 'preparing') {
    status = (
      <StatusCard
        icon={Loader2}
        spin
        title={localize('com_roihu_preparing_title', { 0: session.project ?? '' })}
        body={localize('com_roihu_preparing_body')}
      >
        <div className="mt-3">{stopButton}</div>
      </StatusCard>
    );
  } else if (session.state === 'queued') {
    status = (
      <QueuedCard session={session}>
        <div className="mt-3">{stopButton}</div>
      </QueuedCard>
    );
  } else if (session.state === 'starting') {
    status = (
      <StatusCard
        icon={Loader2}
        spin
        title={localize('com_roihu_starting_title')}
        body={localize('com_roihu_starting_body')}
      >
        <div className="mt-3">{stopButton}</div>
      </StatusCard>
    );
  } else if (session.state === 'running') {
    status = (
      <StatusCard
        icon={connectFailed ? Server : Loader2}
        spin={!connectFailed}
        title={localize('com_roihu_running_title')}
        body={localize(connectFailed ? 'com_roihu_connect_failed' : 'com_roihu_connecting')}
      >
        <div className="mt-3 flex flex-wrap gap-2">
          {connectFailed && (
            <Button type="button" size="sm" onClick={connect}>
              <RotateCw className="h-3.5 w-3.5" aria-hidden={true} />
              {localize('com_roihu_retry')}
            </Button>
          )}
          {stopButton}
        </div>
      </StatusCard>
    );
  } else if (session.state === 'unknown') {
    status = (
      <StatusCard
        icon={Loader2}
        spin
        title={localize('com_roihu_unknown_title')}
        body={session.message ?? localize('com_roihu_unknown_body')}
      >
        <div className="mt-3">{stopButton}</div>
      </StatusCard>
    );
  } else if (session.state === 'offline') {
    status = (
      <StatusCard
        icon={Laptop}
        title={localize('com_roihu_offline_title', { 0: session.machine ?? '' })}
        body={session.message ?? localize('com_roihu_offline_body')}
      >
        <div className="mt-3">{stopButton}</div>
      </StatusCard>
    );
  } else if (session.state === 'linking') {
    status = (
      <StatusCard
        icon={Loader2}
        spin
        title={localize('com_roihu_linking_title', { 0: session.machine ?? '' })}
        body={localize('com_roihu_linking_body')}
      >
        <div className="mt-3">{stopButton}</div>
      </StatusCard>
    );
  } else if (session.state === 'ended' && session.message) {
    status = <p className="text-text-secondary mb-4 text-sm">{session.message}</p>;
  }

  if (session?.state === 'running' && connected) {
    let label = localize('com_roihu_bar_running');
    if (attached) {
      label = localize('com_roihu_bar_machine', { 0: session.machine ?? '' });
    } else if (containers) {
      label = localize('com_roihu_containers_bar_running');
    }
    // A Roihu job's project, resources, end and token; a session container has none.
    const details =
      attached || session.project == null
        ? ''
        : [
            localize('com_roihu_bar_details', {
              0: session.project ?? '',
              1: String(session.cores ?? ''),
              2: String(session.memory ?? ''),
            }),
            until ? localize('com_roihu_bar_until', { 0: until }) : '',
            token,
          ]
            .filter(Boolean)
            .join(' · ');
    return (
      <div className="border-border-light flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm">
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-status-success inline-flex items-center gap-1.5">
            <CircleCheck className="h-4 w-4" aria-hidden={true} />
            {label}
          </span>
          {details && <span className="text-text-secondary">{details}</span>}
        </div>
        <div className="flex items-center gap-2">
          {notice && (
            <p className="text-text-destructive text-sm" role="alert">
              {notice}
            </p>
          )}
          {stopButton}
        </div>
      </div>
    );
  }

  const closeFrame = closeUrl && (
    <iframe src={closeUrl} title={localize('com_roihu_frame_title')} className="hidden" />
  );
  const copyButton = (command: string) => (
    <Button type="button" size="sm" onClick={() => copyCommand(command)}>
      <Copy className="h-3.5 w-3.5" aria-hidden={true} />
      {localize(copied === command ? 'com_roihu_attach_copied' : 'com_roihu_attach_copy')}
    </Button>
  );
  const pull = pairing?.image ? `docker pull ${pairing.image}` : '';
  const expired = left === 0;
  const commandClass =
    'bg-surface-secondary text-text-primary mb-3 overflow-x-auto rounded-lg p-3 text-xs break-all whitespace-pre-wrap';

  // A local install without a session: Reports runs on this computer, below this bar. On a
  // server install with session containers, the bar starts this report's session.
  if ((local || containers) && session != null && !active) {
    return (
      <div className="border-border-light border-b px-4 py-2 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-text-secondary">
            {session.message ??
              localize(containers ? 'com_roihu_containers_bar' : 'com_roihu_local_bar')}
          </p>
          {!pairing && (
            <div className="flex flex-wrap gap-2">
              {containers && (
                <Button type="button" size="sm" onClick={start} disabled={busy}>
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden={true} />}
                  {localize('com_roihu_containers_start')}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={startPairing}
                disabled={busy}
              >
                <Laptop className="h-3.5 w-3.5" aria-hidden={true} />
                {localize('com_roihu_attach_start')}
              </Button>
            </div>
          )}
        </div>
        {notice && (
          <p className="text-text-destructive mt-2 text-sm" role="alert">
            {notice}
          </p>
        )}
        {pairing && (
          <div className="mt-3 max-w-3xl pb-2">
            <p className="text-text-primary mb-2">{localize('com_roihu_link_intro')}</p>
            <pre className="bg-surface-secondary text-text-primary mb-2 overflow-x-auto rounded-lg p-3 text-xs break-all whitespace-pre-wrap">
              <code>{pairing.command}</code>
            </pre>
            <div className="mb-3">{copyButton(pairing.command)}</div>
            <p className="text-text-secondary mb-2">{localize('com_roihu_link_then')}</p>
            <label
              htmlFor={`${uid}-pairing`}
              className="text-text-primary mb-1 block text-sm font-medium"
            >
              {localize('com_roihu_link_label')}
            </label>
            <textarea
              id={`${uid}-pairing`}
              rows={3}
              spellCheck={false}
              autoComplete="off"
              className={cn(inputClass, 'mb-3 font-mono text-xs')}
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                onClick={submitLink}
                disabled={busy || !linkText.trim()}
              >
                {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden={true} />}
                {localize('com_roihu_link_connect')}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setPairing(null)}>
                {localize('com_roihu_attach_cancel')}
              </Button>
            </div>
          </div>
        )}
        {closeFrame}
      </div>
    );
  }

  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto px-6 py-6">
      <HelixBackground />
      <section
        aria-labelledby={`${uid}-title`}
        className="border-border-light bg-surface-primary relative z-[1] mx-auto w-full max-w-xl rounded-2xl border p-6 text-left shadow-md"
      >
        <div className="mb-1 flex items-center gap-2">
          <Server className="text-text-secondary h-5 w-5" aria-hidden={true} />
          <h2 id={`${uid}-title`} className="text-text-primary text-base font-semibold">
            {localize(heading.title)}
          </h2>
        </div>
        <p className="text-text-secondary mb-5 text-sm">{localize(heading.intro)}</p>

        <div role="status" aria-live="polite">
          {status}
          {notice && (
            <p className="text-text-destructive mb-4 text-sm" role="alert">
              {notice}
            </p>
          )}
        </div>

        {openUrl && (
          <iframe src={openUrl} title={localize('com_roihu_frame_title')} className="hidden" />
        )}
        {closeFrame}

        {pairing && (
          <div className="border-border-light rounded-xl border p-4">
            {pull && (
              <>
                <p className="text-text-primary mb-2 text-sm">
                  {localize('com_roihu_attach_pull')}
                </p>
                <pre className={commandClass}>
                  <code>{pull}</code>
                </pre>
                <div className="mb-4">{copyButton(pull)}</div>
              </>
            )}
            <p className="text-text-primary mb-2 text-sm">
              {localize(expired ? 'com_roihu_attach_expired' : 'com_roihu_attach_command')}
            </p>
            {!expired && (
              <pre className={commandClass}>
                <code>{pairing.command}</code>
              </pre>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {expired ? (
                <Button type="button" size="sm" onClick={startPairing} disabled={busy}>
                  <RotateCw className="h-3.5 w-3.5" aria-hidden={true} />
                  {localize('com_roihu_attach_new_code')}
                </Button>
              ) : (
                copyButton(pairing.command)
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => setPairing(null)}>
                {localize('com_roihu_attach_cancel')}
              </Button>
              {!expired && (
                <span className="text-text-secondary inline-flex items-center gap-1.5 text-xs">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden={true} />
                  {localize('com_roihu_attach_waiting')}
                  {left != null && (
                    <span>{localize('com_roihu_attach_valid', { 0: minutes(left) })}</span>
                  )}
                </span>
              )}
            </div>
          </div>
        )}

        {session != null && !active && !pairing && !local && (
          <form noValidate onSubmit={launch} aria-describedby={`${uid}-required`}>
            <p id={`${uid}-required`} className="text-text-secondary mb-3 text-xs">
              {localize('com_roihu_required')}
            </p>
            <TextField
              id={`${uid}-project`}
              label={localize('com_roihu_project')}
              placeholder="project_1234567"
              autoComplete="off"
              spellCheck={false}
              value={values.project}
              onChange={setField('project')}
              error={errors.project}
              inputRef={(el) => (refs.current.project = el)}
              hint={localize('com_roihu_project_hint')}
            />
            <fieldset className="mb-1">
              <legend className="text-text-primary mb-2 text-sm font-medium">
                {localize('com_roihu_resources')}
              </legend>
              <div className="grid grid-cols-3 gap-3">
                <TextField
                  id={`${uid}-cores`}
                  label={localize('com_roihu_cores')}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={32}
                  step={1}
                  value={values.cores}
                  onChange={setField('cores')}
                  error={errors.cores}
                  inputRef={(el) => (refs.current.cores = el)}
                  hint={localize('com_roihu_cores_hint')}
                />
                <TextField
                  id={`${uid}-memory`}
                  label={localize('com_roihu_memory')}
                  type="number"
                  inputMode="numeric"
                  min={2}
                  max={64}
                  step={1}
                  value={values.memory}
                  onChange={setField('memory')}
                  error={errors.memory}
                  inputRef={(el) => (refs.current.memory = el)}
                  hint={localize('com_roihu_memory_hint')}
                />
                <TextField
                  id={`${uid}-hours`}
                  label={localize('com_roihu_hours')}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={36}
                  step={1}
                  value={values.hours}
                  onChange={setField('hours')}
                  error={errors.hours}
                  inputRef={(el) => (refs.current.hours = el)}
                  hint={localize('com_roihu_hours_hint')}
                />
              </div>
            </fieldset>
            <TextField
              id={`${uid}-token`}
              label={localize('com_roihu_token')}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={localize('com_roihu_token_placeholder')}
              value={values.token}
              onChange={setField('token')}
              error={errors.token}
              inputRef={(el) => (refs.current.token = el)}
              hint={
                <>
                  {localize('com_roihu_token_hint')}{' '}
                  <a
                    href="https://my.csc.fi/firecrest-token"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="focus-visible:ring-focus-control underline focus-visible:ring-2 focus-visible:outline-none"
                  >
                    {localize('com_roihu_token_link')}
                  </a>
                </>
              }
            />
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={busy}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden={true} />}
                {localize('com_roihu_launch')}
              </Button>
              <span className="text-text-secondary text-xs">{localize('com_roihu_keys_note')}</span>
            </div>
          </form>
        )}

        {session != null && !active && !pairing && !local && (
          <div className="border-border-light mt-6 border-t pt-5">
            <h3 className="text-text-primary mb-1 flex items-center gap-2 text-sm font-semibold">
              <Laptop className="text-text-secondary h-4 w-4" aria-hidden={true} />
              {localize('com_roihu_attach_or')}
            </h3>
            <p className="text-text-secondary mb-3 text-sm">{localize('com_roihu_attach_intro')}</p>
            <Button type="button" variant="outline" onClick={startPairing} disabled={busy}>
              {localize('com_roihu_attach_start')}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
