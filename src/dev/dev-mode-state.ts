import type { PageManager } from "../browser/page-manager.js";
import type { ReloadEvent } from "../types/page-representation.js";
import type { CharlotteConfig } from "../types/config.js";
import { StaticServer, type StaticServerInfo } from "./static-server.js";
import { FileWatcher } from "./file-watcher.js";
import { logger } from "../utils/logger.js";

export interface DevServeOptions {
  directoryPath: string;
  port?: number;
  watch: boolean;
  pageManager: PageManager;
  /** Use polling for file watching. Slower but avoids inotify limits. */
  usePolling?: boolean;
}

export class DevModeState {
  private config: CharlotteConfig;

  constructor(config: CharlotteConfig) {
    this.config = config;
  }

  private staticServer = new StaticServer();
  private fileWatcher = new FileWatcher();
  private pendingReloadEvent: ReloadEvent | null = null;
  private reloadInProgress: Promise<void> | null = null;
  /** Set when files change during a reload; the running reload loop goes round once more. */
  private trailingReloadRequested = false;

  async startServing(options: DevServeOptions): Promise<StaticServerInfo> {
    // Stop any existing serving session first
    await this.stopAll();

    const serverInfo = await this.staticServer.start({
      directoryPath: options.directoryPath,
      allowedRoot: this.config.allowedWorkspaceRoot,
      port: options.port,
    });

    if (options.watch) {
      await this.fileWatcher.start({
        directoryPath: options.directoryPath,
        onFilesChanged: (changedFiles) => {
          this.handleFilesChanged(changedFiles, options.pageManager);
        },
        usePolling: options.usePolling,
      });
    }

    return serverInfo;
  }

  async stopAll(): Promise<void> {
    try {
      if (this.fileWatcher.isWatching()) {
        await this.fileWatcher.stop();
      }
    } catch (error) {
      logger.warn("File watcher stop failed during shutdown", error);
    }
    try {
      if (this.staticServer.isRunning()) {
        await this.staticServer.stop();
      }
    } catch (error) {
      logger.warn("Static server stop failed during shutdown", error);
    }
    this.pendingReloadEvent = null;
    this.reloadInProgress = null;
    this.trailingReloadRequested = false;
  }

  consumePendingReloadEvent(): ReloadEvent | null {
    const event = this.pendingReloadEvent;
    this.pendingReloadEvent = null;
    return event;
  }

  isServing(): boolean {
    return this.staticServer.isRunning();
  }

  getServerInfo(): StaticServerInfo | null {
    return this.staticServer.getInfo();
  }

  private handleFilesChanged(changedFiles: string[], pageManager: PageManager): void {
    // Merge with any existing pending event (accumulate files)
    if (this.pendingReloadEvent) {
      const existingFiles = new Set(this.pendingReloadEvent.files_changed);
      for (const file of changedFiles) {
        existingFiles.add(file);
      }
      this.pendingReloadEvent = {
        trigger: "file_change",
        files_changed: [...existingFiles],
        timestamp: new Date().toISOString(),
      };
    } else {
      this.pendingReloadEvent = {
        trigger: "file_change",
        files_changed: changedFiles,
        timestamp: new Date().toISOString(),
      };
    }

    // One reload runs at a time. A change that arrives while a reload is in
    // progress is already merged into pendingReloadEvent above; here it only
    // asks for one more reload after the current one, so the page does not
    // stay stale (#203). The lock is held by the whole run, trailing reloads
    // included, and is released only when the run ends: releasing it when the
    // first reload finished let a third save start a concurrent page.reload().
    if (this.reloadInProgress) {
      logger.debug("Reload already in progress; trailing reload will run when current finishes");
      this.trailingReloadRequested = true;
      return;
    }

    const reloadRun = this.runReloads(pageManager, changedFiles).finally(() => {
      // stopAll() may have dropped this run and a later one may have started.
      if (this.reloadInProgress === reloadRun) {
        this.reloadInProgress = null;
      }
    });
    this.reloadInProgress = reloadRun;
  }

  /**
   * Reload the active page, then once more for as long as changes arrived
   * during the previous reload. Any number of changes during one reload
   * collapse into a single trailing reload. Never rejects.
   */
  private async runReloads(pageManager: PageManager, changedFiles: string[]): Promise<void> {
    let isTrailingReload = false;
    do {
      this.trailingReloadRequested = false;
      if (!pageManager.hasPages()) {
        if (!isTrailingReload) logger.warn("No active page to reload after file change");
        return;
      }
      try {
        await pageManager.getActivePage().reload({ waitUntil: "load" });
        if (isTrailingReload) {
          logger.info("Trailing page reload completed after file change");
        } else {
          logger.info("Page reloaded after file change", { files: changedFiles });
        }
      } catch (error: unknown) {
        logger.warn(
          isTrailingReload
            ? "Failed to run trailing reload after file change"
            : "Failed to reload page after file change",
          error,
        );
      }
      isTrailingReload = true;
    } while (this.trailingReloadRequested);
  }
}
