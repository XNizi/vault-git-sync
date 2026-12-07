/**
 * Decides when to sync and whether a sync may push. Platform-free so it can be
 * tested. Policy (design doc 5.11, 5.14 and GitHub's write limits):
 *  - poll every `pollMs` while visible: pull-only unless pushing is allowed
 *  - after a local edit: sync `editDebounceMs` after typing stops
 *  - pushes are spaced at least `minCommitGapMs` apart (except when leaving the app)
 *  - an hourly write budget below GitHub's 500/h limit
 *  - after a rate-limit error, wait as long as GitHub says (at least 60 s)
 */
export interface SchedulerConfig {
  pollMs: number;
  editDebounceMs: number;
  minCommitGapMs: number;
  hourlyWriteBudget: number;
}

export const DEFAULT_SCHEDULER: SchedulerConfig = {
  pollMs: 10_000,
  editDebounceMs: 4_000,
  minCommitGapMs: 30_000,
  hourlyWriteBudget: 400,
};

export class SyncPolicy {
  private lastPush = 0;
  private writes: number[] = [];
  private pausedUntil = 0;
  private dirtySince: number | null = null;

  constructor(
    private readonly cfg: SchedulerConfig = DEFAULT_SCHEDULER,
    private readonly now: () => number = () => Date.now(),
  ) {}

  noteLocalEdit(): void {
    if (this.dirtySince === null) this.dirtySince = this.now();
  }

  /** Is a network call allowed at all right now? */
  canSync(): boolean {
    return this.now() >= this.pausedUntil;
  }

  /** Remaining writes in the rolling hour. */
  writesLeft(): number {
    const hourAgo = this.now() - 3_600_000;
    this.writes = this.writes.filter((t) => t > hourAgo);
    return Math.max(0, this.cfg.hourlyWriteBudget - this.writes.length);
  }

  /** May this sync push local changes? `leaving` = app going to background. */
  mayPush(leaving = false): boolean {
    if (this.writesLeft() < 4) return false;
    if (leaving) return true;
    return this.now() - this.lastPush >= this.cfg.minCommitGapMs;
  }

  /** Per-sync write cap handed to the engine. */
  writeCapForSync(): number {
    return Math.min(40, this.writesLeft());
  }

  recordSync(writeRequests: number, pushedSomething: boolean, stillDirty: boolean): void {
    const t = this.now();
    for (let i = 0; i < writeRequests; i++) this.writes.push(t);
    if (pushedSomething) this.lastPush = t;
    this.dirtySince = stillDirty ? (this.dirtySince ?? t) : null;
  }

  recordRateLimit(retryAfterSec?: number): void {
    this.pausedUntil = this.now() + Math.max(60, retryAfterSec ?? 60) * 1000;
  }

  pausedForMs(): number {
    return Math.max(0, this.pausedUntil - this.now());
  }

  /** Milliseconds until a push becomes allowed (0 = now). */
  msUntilPushAllowed(): number {
    return Math.max(0, this.lastPush + this.cfg.minCommitGapMs - this.now());
  }

  get config(): SchedulerConfig {
    return this.cfg;
  }
}
