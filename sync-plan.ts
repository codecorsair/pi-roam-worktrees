import { resolvedPath, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { SyncPolicy } from "./sync-contract.ts";

export type Tracked = { path: string; session: WorkspaceId | null; pending: boolean };

export function normalizedFolder(path: string): string | undefined {
  const full = resolvedPath(path, "");
  return full?.startsWith("/") ? full : full?.replaceAll("\\", "/");
}

export function inScope(paths: readonly string[], policy: SyncPolicy): boolean {
  const matches = (root: string) => paths.some((path) => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`));
  return policy.enabled && policy.include.some(matches) && !policy.exclude.some(matches);
}

/** Only new registrations become pending by default. A newly enabled scope takes a baseline. */
export function planSync(previous: readonly Tracked[], registered: readonly string[], mode: "baseline" | "poll" | "backfill") {
  const old = new Map(previous.map((entry) => [entry.path, entry]));
  const rows = new Map<string, Tracked>();
  for (const path of registered) {
    const entry = old.get(path);
    rows.set(path, {
      path,
      session: entry?.session ?? null,
      pending: !entry?.session && (mode === "backfill" || (mode === "poll" && (entry === undefined || entry.pending))),
    });
    old.delete(path);
  }
  const absent = [...old.values()].filter((entry) => entry.session !== null);
  for (const entry of absent) rows.set(entry.path, entry);
  return { rows, absent };
}
