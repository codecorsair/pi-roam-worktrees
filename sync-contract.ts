import { arr, bool, int, method, obj, Server, type Static, TypedPath } from "@earendil-works/pi-roam/v1";
import { worktreesPlugin } from "./plugin.ts";

export const SyncPolicy = obj({
  enabled: bool(),
  archiveRemoved: bool(),
  include: arr(TypedPath, { max: 100 }),
  exclude: arr(TypedPath, { max: 100 }),
});
export type SyncPolicy = Static<typeof SyncPolicy>;

export const SyncReport = obj({ created: int(), failed: int() });
export type SyncReport = Static<typeof SyncReport>;

export const SyncSettings = worktreesPlugin.remote("sync-settings", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    read: method(obj({}), SyncPolicy),
    save: method(SyncPolicy, SyncPolicy),
    backfill: method(obj({}), SyncReport),
  },
});
