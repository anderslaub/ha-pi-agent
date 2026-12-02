/**
 * One lane per session: everything that makes the agent answer in a session (a user's turn, a turn of its own such
 * as a hamster's report or a prompt run, a wake-up, an early answer) takes the lane first and lets go of it when
 * it is done. So nothing ever calls prompt() on a session that is still answering (pi throws "Agent is already
 * processing"), and nothing of one answer leaks into another. Waiters go first come, first served.
 */

export type Release = () => void;

interface Waiter {
  what: string;
  grant: (release: Release) => void;
}

export class Lane {
  /** what holds the lane now ("turn", "task", "own", "wakeup", "early", ...), undefined when free */
  holder?: string;
  private waiters: Waiter[] = [];

  get busy(): boolean {
    return this.holder !== undefined;
  }

  /** How many wait for it */
  get waiting(): number {
    return this.waiters.length;
  }

  /** Take the lane now if it is free */
  tryAcquire(what: string): Release | undefined {
    if (this.holder !== undefined) return undefined;
    this.holder = what;
    return this.releaser();
  }

  /**
   * Take the lane when it is free (in turn). With a timeout: undefined when it was not free in time (the place in
   * the queue is given up).
   */
  acquire(what: string, timeoutMs?: number): Promise<Release | undefined> {
    const now = this.tryAcquire(what);
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const waiter: Waiter = {
        what,
        grant: (release) => {
          if (timer) clearTimeout(timer);
          resolve(release);
        },
      };
      this.waiters.push(waiter);
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) {
            this.waiters.splice(i, 1);
            resolve(undefined);
          }
        }, Math.max(0, timeoutMs));
        timer.unref?.();
      }
    });
  }

  /** Say what holds it now (a turn that went on in the background becomes a "task") */
  relabel(what: string): void {
    if (this.holder !== undefined) this.holder = what;
  }

  private releaser(): Release {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiters.shift();
      if (next) {
        this.holder = next.what;
        next.grant(this.releaser());
      } else {
        this.holder = undefined;
      }
    };
  }
}
