// Process-wide switch state shared by the hooks, the mirror and the retry worker.

export interface SwitchStats {
  mirroredCommits: number;
  mirroredDocs: number;
  skippedStale: number;
  mirrorFailures: number;
  retried: number;
  retrySucceeded: number;
  /** Shadow comparisons started (sampled reads). */
  shadowReads: number;
  /** Shadow comparisons finished (matched or mismatched). */
  shadowCompared: number;
  shadowMismatches: number;
  /** Shadow comparisons that could not run (docstore error). */
  shadowFailures: number;
  routedReads: number;
  routedReadFallbacks: number;
}

export const stats: SwitchStats = {
  mirroredCommits: 0,
  mirroredDocs: 0,
  skippedStale: 0,
  mirrorFailures: 0,
  retried: 0,
  retrySucceeded: 0,
  shadowReads: 0,
  shadowCompared: 0,
  shadowMismatches: 0,
  shadowFailures: 0,
  routedReads: 0,
  routedReadFallbacks: 0,
};

/** A copy of the counters (for a status endpoint or a metrics exporter). */
export function getSwitchStats(): SwitchStats {
  return { ...stats };
}

export function resetStats(): void {
  for (const k of Object.keys(stats) as (keyof SwitchStats)[]) stats[k] = 0;
}

/** Original (unpatched) methods of the real SDK, captured when the hooks are installed. */
export const originals: {
  commit?: (this: any, opts?: any) => Promise<any>;
  getAll?: (this: any, ...args: any[]) => Promise<any[]>;
  queryGet?: (this: any) => Promise<any>;
  aggregate?: (this: any, ...args: any[]) => any;
  aggregateGet?: (this: any) => Promise<any>;
  docOnSnapshot?: (this: any, ...args: any[]) => () => void;
  queryOnSnapshot?: (this: any, ...args: any[]) => () => void;
} = {};

/** Real Firestore instances that must never be mirrored or routed (for example a mirror target that is itself real Firestore). */
export const excluded = new WeakSet<object>();

// One Firebase project per process. Docstore databases, the failure queue, the mirror locks and the retry worker
// are keyed by databaseId; a second project's "(default)" would share them and the retry worker could re-read one
// project's path through the other's Firestore. So the first project seen in a switched mode is the only one.
let switchProject: string | null = null;

/** The project of a real Firestore instance, when firebase-admin knows it already. */
export function projectOf(db: any): string | undefined {
  try {
    return db?._projectId ?? db?._settings?.projectId ?? undefined;
  } catch {
    return undefined;
  }
}

/** Throw when `project` is not the project this process switched first. */
export function assertSingleProject(project: string | undefined): void {
  if (!project) return;
  if (switchProject === null) switchProject = project;
  else if (project !== switchProject) {
    throw new Error(
      `cinder-switch: Firestore project ${project} in a process that already switched project ${switchProject}. ` +
        `The switch serves one project per process (its docstore databases and failure queue are keyed by databaseId); ` +
        `run the other project in its own process, or keep it in firestore mode with control.excludedFirestores.`
    );
  }
}

/** Forget the switched project (tests). */
export function resetSwitchProject(): void {
  switchProject = null;
}

/** One real Firestore per databaseId seen by this process, used by the retry worker. */
export const realDbs = new Map<string, any>();

export function registerRealDb(db: any): void {
  if (!db || excluded.has(db)) return;
  assertSingleProject(projectOf(db));
  const id = db.databaseId ?? "(default)";
  if (!realDbs.has(id)) realDbs.set(id, db);
}

export type Logger = (event: string, detail: Record<string, unknown>) => void;

let logger: Logger = (event, detail) => {
  console.warn(`[cinder-${event}] ${JSON.stringify(detail)}`);
};

export function setSwitchLogger(l: Logger): void {
  logger = l;
}

export function log(event: string, detail: Record<string, unknown>): void {
  try {
    logger(event, detail);
  } catch {
    // logging must never break a request
  }
}
