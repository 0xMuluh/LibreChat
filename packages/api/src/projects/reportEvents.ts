/** What happened to a report's session or its published site; `report` is its project's id. */
export interface ReportEventPayloads {
  /** `place`: a container on this server, or a job on the cluster. */
  'report.session.started': { report: string; userId: string; place: 'server' | 'cluster' };
  /** The user opened one of their reports, in its session or on a computer of their own. */
  'report.session.opened': { report: string; userId: string };
  /**
   * The user stopped the session, and its container or job is gone. Not raised for a session that
   * ends by itself, nor for a job that could not be cancelled and runs on to its time limit.
   */
  'report.session.stopped': { report: string; userId: string };
  /** The user connected a computer of their own, which serves all their reports. */
  'report.machine.linked': { userId: string };
  'report.machine.unlinked': { userId: string };
  /** Who may see the published site was set or changed; the site itself may not be there yet. */
  'report.access.changed': {
    report: string;
    userId: string;
    name: string;
    visibility: 'public' | 'private';
    emails: string[];
    signedIn: boolean;
  };
  'report.published': {
    report: string;
    userId: string;
    name: string;
    visibility: 'public' | 'private';
    bytes: number;
    files: number;
  };
  'report.unpublished': { report: string; userId: string; name: string };
}

export type ReportEventListener = <E extends keyof ReportEventPayloads>(
  event: E,
  payload: ReportEventPayloads[E],
) => void;
