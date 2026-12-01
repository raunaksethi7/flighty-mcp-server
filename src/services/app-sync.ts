import { execFile } from "node:child_process";

export const FLIGHTY_BUNDLE_ID = "com.flightyapp.flighty";

/**
 * Waits for a change made through Flighty's API to reach this Mac's Flighty data, which every
 * read tool reads. Flighty's Mac app only pulls server changes while it's in front, so a write
 * isn't visible to reads until the app has been brought forward and has synced.
 */
export interface LocalSync {
  /** Resolves true once `isDone` reports the change in the local data, false at the time limit. */
  awaitChange(isDone: () => boolean): Promise<boolean>;
}

export type AppSyncDeps = {
  run: (file: string, args: string[]) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  timeoutMs: number;
  intervalMs: number;
};

function runCommand(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 10_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout)
    );
  });
}

const DEFAULT_DEPS: AppSyncDeps = {
  run: runCommand,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  timeoutMs: 45_000,
  intervalMs: 1_000,
};

/**
 * Brings Flighty forward so it syncs, polls the local data until the change shows, then puts
 * back whichever app was in front before. Does nothing on screen when the change is already there.
 */
export class FlightyAppSync implements LocalSync {
  private deps: AppSyncDeps;

  constructor(deps: Partial<AppSyncDeps> = {}) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  async awaitChange(isDone: () => boolean): Promise<boolean> {
    if (this.check(isDone)) return true;

    const previous = await this.frontBundleId();
    await this.deps.run("open", ["-b", FLIGHTY_BUNDLE_ID]).catch((error) => {
      console.error("Couldn't bring Flighty forward:", error);
    });

    const deadline = this.deps.now() + this.deps.timeoutMs;
    let done = false;
    while (!done && this.deps.now() < deadline) {
      await this.deps.sleep(this.deps.intervalMs);
      done = this.check(isDone);
    }

    if (previous && previous !== FLIGHTY_BUNDLE_ID) {
      await this.deps.run("open", ["-b", previous]).catch(() => undefined);
    }
    return done;
  }

  /** A failed read of the local data (Flighty mid-write, say) counts as not synced yet. */
  private check(isDone: () => boolean): boolean {
    try {
      return isDone();
    } catch {
      return false;
    }
  }

  /** The bundle id of the app in front, from `lsappinfo`, or null when it can't be read. */
  private async frontBundleId(): Promise<string | null> {
    try {
      const asn = (await this.deps.run("lsappinfo", ["front"])).trim();
      if (!asn) return null;
      const info = await this.deps.run("lsappinfo", ["info", "-only", "bundleid", asn]);
      return /bundleID="([^"]+)"/i.exec(info)?.[1] ?? null;
    } catch {
      return null;
    }
  }
}
