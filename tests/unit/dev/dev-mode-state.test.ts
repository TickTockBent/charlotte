import { createDefaultConfig } from "../../../src/types/config.js";
import { describe, it, expect, vi } from "vitest";
import { DevModeState } from "../../../src/dev/dev-mode-state.js";
import type { PageManager } from "../../../src/browser/page-manager.js";

/** A deferred promise whose resolve handle is exposed so a test can settle it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("DevModeState", () => {
  describe("consumePendingReloadEvent", () => {
    it("returns null when no events are pending", () => {
      const devModeState = new DevModeState(createDefaultConfig());
      expect(devModeState.consumePendingReloadEvent()).toBeNull();
    });

    it("returns null when called again after consumption", () => {
      const devModeState = new DevModeState(createDefaultConfig());
      // No events buffered
      expect(devModeState.consumePendingReloadEvent()).toBeNull();
      expect(devModeState.consumePendingReloadEvent()).toBeNull();
    });

    it("isServing returns false initially", () => {
      const devModeState = new DevModeState(createDefaultConfig());
      expect(devModeState.isServing()).toBe(false);
    });

    it("getServerInfo returns null initially", () => {
      const devModeState = new DevModeState(createDefaultConfig());
      expect(devModeState.getServerInfo()).toBeNull();
    });

    it("stopAll succeeds when nothing is running", async () => {
      const devModeState = new DevModeState(createDefaultConfig());
      // Should not throw
      await devModeState.stopAll();
    });
  });

  describe("trailing reload on mid-reload file change (#203)", () => {
    it("schedules a second reload when a change arrives while a reload is in progress", async () => {
      const devModeState = new DevModeState(createDefaultConfig());

      // First reload blocks until we resolve it, so the second file change
      // arrives while reloadInProgress is set.
      const firstReload = deferred<void>();
      let reloadCount = 0;
      const reload = vi.fn(() => {
        reloadCount += 1;
        // First call returns the blocking deferred; later (trailing) calls
        // resolve immediately.
        return reloadCount === 1 ? firstReload.promise : Promise.resolve();
      });

      const mockPageManager = {
        hasPages: () => true,
        getActivePage: () => ({ reload }) as unknown,
      } as unknown as PageManager;

      // Reach the private handler — it is the file-watcher callback.
      const handleFilesChanged = (
        devModeState as unknown as {
          handleFilesChanged: (changed: string[], pm: PageManager) => void;
        }
      ).handleFilesChanged.bind(devModeState);

      // First change kicks off reload #1 (still pending).
      handleFilesChanged(["a.html"], mockPageManager);
      expect(reload).toHaveBeenCalledTimes(1);

      // Second change arrives mid-reload — must NOT reload immediately; instead
      // a trailing reload is chained onto the in-progress one.
      handleFilesChanged(["b.html"], mockPageManager);
      expect(reload).toHaveBeenCalledTimes(1);

      // The accumulated pending event should now include both files.
      const pending = devModeState.consumePendingReloadEvent();
      expect(pending).not.toBeNull();
      expect(pending!.files_changed).toEqual(expect.arrayContaining(["a.html", "b.html"]));

      // Let the first reload finish; the trailing reload then runs.
      firstReload.resolve();
      // Flush the chained microtasks/promises.
      await vi.waitFor(() => {
        expect(reload).toHaveBeenCalledTimes(2);
      });
    });

    it("never runs two reloads at once when saves keep arriving", async () => {
      const devModeState = new DevModeState(createDefaultConfig());

      // Every reload blocks until the test releases it, so the test controls
      // exactly which reload is in flight when each file change arrives.
      const pendingReloads: Array<ReturnType<typeof deferred<void>>> = [];
      let reloadsInFlight = 0;
      let maximumReloadsInFlight = 0;
      const reload = vi.fn(() => {
        const pendingReload = deferred<void>();
        pendingReloads.push(pendingReload);
        reloadsInFlight += 1;
        maximumReloadsInFlight = Math.max(maximumReloadsInFlight, reloadsInFlight);
        return pendingReload.promise.then(() => {
          reloadsInFlight -= 1;
        });
      });
      const mockPageManager = {
        hasPages: () => true,
        getActivePage: () => ({ reload }) as unknown,
      } as unknown as PageManager;
      const handleFilesChanged = (
        devModeState as unknown as {
          handleFilesChanged: (changed: string[], pm: PageManager) => void;
        }
      ).handleFilesChanged.bind(devModeState);

      // Save 1 starts reload #1. Save 2 arrives during it and asks for a
      // trailing reload.
      handleFilesChanged(["a.html"], mockPageManager);
      handleFilesChanged(["b.html"], mockPageManager);
      expect(reload).toHaveBeenCalledTimes(1);

      // Reload #1 finishes; the trailing reload #2 starts and stays in flight.
      pendingReloads[0].resolve();
      await vi.waitFor(() => {
        expect(reload).toHaveBeenCalledTimes(2);
      });
      // Let every continuation of reload #1 run, including the one that used
      // to release the lock.
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Save 3 arrives while reload #2 is running. Reload #1's completion used
      // to clear the lock here, so this save started reload #3 alongside #2.
      handleFilesChanged(["c.html"], mockPageManager);
      expect(reload).toHaveBeenCalledTimes(2);
      expect(maximumReloadsInFlight).toBe(1);

      // Reload #2 finishes; save 3 gets its own trailing reload.
      pendingReloads[1].resolve();
      await vi.waitFor(() => {
        expect(reload).toHaveBeenCalledTimes(3);
      });
      pendingReloads[2].resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reloadsInFlight).toBe(0);
      expect(maximumReloadsInFlight).toBe(1);

      // The lock is released once the run ends: the next save reloads at once.
      handleFilesChanged(["d.html"], mockPageManager);
      expect(reload).toHaveBeenCalledTimes(4);
      pendingReloads[3].resolve();
    });

    it("collapses several saves during one reload into a single trailing reload", async () => {
      const devModeState = new DevModeState(createDefaultConfig());
      const firstReload = deferred<void>();
      let reloadCount = 0;
      const reload = vi.fn(() => {
        reloadCount += 1;
        return reloadCount === 1 ? firstReload.promise : Promise.resolve();
      });
      const mockPageManager = {
        hasPages: () => true,
        getActivePage: () => ({ reload }) as unknown,
      } as unknown as PageManager;
      const handleFilesChanged = (
        devModeState as unknown as {
          handleFilesChanged: (changed: string[], pm: PageManager) => void;
        }
      ).handleFilesChanged.bind(devModeState);

      handleFilesChanged(["a.html"], mockPageManager);
      handleFilesChanged(["b.html"], mockPageManager);
      handleFilesChanged(["c.html"], mockPageManager);
      handleFilesChanged(["d.html"], mockPageManager);
      firstReload.resolve();

      await vi.waitFor(() => {
        expect(reload).toHaveBeenCalledTimes(2);
      });
      // Give any further (unwanted) reload a chance to start.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reload).toHaveBeenCalledTimes(2);
      expect(devModeState.consumePendingReloadEvent()!.files_changed).toEqual(
        expect.arrayContaining(["a.html", "b.html", "c.html", "d.html"]),
      );
    });
  });
});
