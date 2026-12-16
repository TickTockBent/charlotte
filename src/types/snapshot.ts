import type { PageRepresentation } from "./page-representation.js";
import type { DocumentKey } from "../browser/page-manager.js";

export interface Snapshot {
  id: number;
  timestamp: string;
  representation: PageRepresentation;
  /**
   * The tab and document this snapshot was rendered from, read before the
   * render started. renderAfterAction compares it with the document after an
   * action to decide between the collapsed navigation delta and an
   * element-level diff (#300). Absent when the caller didn't supply one.
   */
  documentKey?: DocumentKey | null;
}

export type DiffChangeType = "added" | "removed" | "moved" | "changed";

export interface DiffChange {
  type: DiffChangeType;
  element?: string;
  detail?: string;
  property?: string;
  from?: unknown;
  to?: unknown;
}

export interface SnapshotDiff {
  from_snapshot: number;
  to_snapshot: number;
  changes: DiffChange[];
  summary: string;
}
