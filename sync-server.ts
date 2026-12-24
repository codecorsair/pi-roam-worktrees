import {
  allow, bool, checkValue, contribute, type Context, type Ctx, deny, forbidden, idOf, int, invalid, json, method, NAME_MAX, nul, obj,
  opt, PersonId, PI_WORKSPACE, type PiRoamPrincipal, reportWarning, SelectionList, until, str, ThingsList, union,
  withAbortSignal, Workspace, WorkspaceId, arr,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { callerKey, OneThing, OwnerAccess, serveSelections, ServerRuntime, Things, type ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import { checkMachine, machineAnswer, MachineConnections, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { AgentKind, SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { checkoutState, gitOn, readRepository } from "./git.ts";
import { messages } from "./messages.ts";
import { worktreesPlugin } from "./plugin.ts";
import { SyncPolicy, SyncReport, SyncSettings } from "./sync-contract.ts";
import { inScope, normalizedFolder, planSync } from "./sync-plan.ts";

const POLL_MS = 30_000;
const PASS_MS = 25_000;
const PROJECT_MS = 5_000;
const EMPTY: SyncPolicy = { enabled: false, archiveRemoved: false, include: [], exclude: [] };
const OK = allow({});
const NOT_OWNER = deny("worktrees: owner required", messages.message("ownerRequired"));

const Projects = worktreesPlugin.selection("sync-projects", {
  kinds: [Project], depth: "below", sort: [{ by: "name", dir: "asc" }],
});
const ProjectState = obj({
  scope: str(), revision: int(),
  entries: arr(obj({ path: str(), session: union([WorkspaceId, nul()]), pending: bool() })),
});
const policies = worktreesPlugin.table("sync-policy", {
  version: 1,
  columns: { key: str(), owner: PersonId, revision: int(), policy: json(SyncPolicy, { version: 1 }) }, key: ["key"],
});
const projects = worktreesPlugin.table("sync-state", {
  version: 1, columns: { project: WorkspaceId, state: json(ProjectState, { version: 1 }) }, key: ["project"],
});
export const SyncStore = worktreesPlugin.local("sync-store", {
  version: 1, params: {},
  members: {
    read: method(obj({}), SyncPolicy),
    save: method(obj({ owner: PersonId, policy: SyncPolicy }), SyncPolicy),
    sweep: method(obj({ backfill: bool(), requestedBy: opt(PersonId) }), SyncReport),
  },
});

type Call = Ctx<PiRoamPrincipal>;
type Person = Extract<PiRoamPrincipal, { kind: "person" }>;
const only = { key: "default" };

export function serveAutoSync(host: Parameters<typeof serveSelections>[0]) {
  serveSelections(host, [Projects]);
  host.serve(SyncStore, (_params, self) => {
    const settings = self.table(policies);
    const tracking = self.table(projects);
    const runtime = self.registry(ServerRuntime);
    const keep = self.registry(MachineConnections);
    // Lost scans and reloads discard removal evidence. A second fresh successful pass must agree before archiving.
    const missing = new Map<WorkspaceId, Set<string>>();
    let sweeping = false;
    let resumeAt: WorkspaceId | undefined;

    async function scan({ backfill, requestedBy }: { backfill: boolean; requestedBy?: PersonId }, context: Context) {
      let scopeReady = false;
      try {
        const config = await self.tx((tx) => tx.get(settings, only), context);
        if (!config?.policy.enabled) {
          missing.clear();
          if (backfill) throw invalid("args", "worktrees: auto-sync is off", { message: messages.message("syncOff") });
          return { created: 0, failed: 0 };
        }
        const actor: Person = { kind: "person", person: requestedBy ?? config.owner, name: "Worktrees auto-sync" };
        return await runtime.value.host.root(async (ctx) => {
          await requireOwner(actor, ctx);
          const things = await ctx.get(Things, {});
          const device = idOf(ThisDevice, { thing: (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value, kind: ThisDevice.name });
          if (!device) { missing.clear(); return { created: 0, failed: 1 }; }
          const global = (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace;
          const selected = await ctx.get(SelectionList, { workspace: global, selection: Projects.name, screen: worktreesPlugin.id("sync") });
          const candidates = await readRows(selected.list, () => selected.more(ctx), ctx);
          const scopeEnv = await reachMachine(things, keep.value, global, device, ctx);
          if (!scopeEnv) { missing.clear(); return { created: 0, failed: 1 }; }
          const policy = await canonicalPolicy(config.policy, scopeEnv.env, ctx);
          const visible = new Set(candidates.map((row) => row.row));
          for (const project of missing.keys()) if (!visible.has(project)) missing.delete(project);
          scopeReady = true;
          let created = 0;
          let failed = 0;
          const start = Math.max(0, candidates.findIndex((row) => row.row === resumeAt));
          const ordered = [...candidates.slice(start), ...candidates.slice(0, start)];
          for (const [index, row] of ordered.entries()) {
            ctx.abortSignal?.throwIfAborted();
            resumeAt = ordered[index + 1]?.row as WorkspaceId | undefined;
            const project = row.row as WorkspaceId;
            try {
              const projectSignal = AbortSignal.timeout(PROJECT_MS);
              const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, projectSignal]) : projectSignal;
              const completed = await runtime.value.host.root(async (ctx) => {
                const { location } = await nearestDefaults(project, ctx);
                if (location?.kind !== "folder" || location.location.machine !== device) return false;
                const { folder } = location.location;
                const normalized = normalizedFolder(folder);
                if (!normalized || !inScope([normalized], policy)) return false;
                checkMachine(device, actor, await machineAnswer(things, project, device, actor, ctx));
                const on = await reachMachine(things, keep.value, project, device, ctx);
                if (!on) throw new Error("worktrees: project machine unavailable");
                const placed = await on.env.canonicalPath(folder, ctx);
                if (!placed.ok) throw placed.error;
                const canonical = normalizedFolder(placed.value);
                if (!canonical || !inScope([canonical], policy)) return false;
                const git = await gitOn(on.env, on.home, on.platform, ctx);
                const repo = await readRepository(git, folder, ctx);
                if (!repo) return false;
                const scope = JSON.stringify([device, repo.common, canonical]);
                const previous = await self.tx(async (tx) => (await tx.get(tracking, { project }))?.state, ctx);
                const sameRepo = previous?.scope === scope ? previous : undefined;
                const baseline = sameRepo?.revision !== config.revision;
                const mode = backfill ? "backfill" : baseline ? "baseline" : "poll";
                const linked = repo.worktrees.filter((entry) => !entry.primary && !entry.bare);
                const { rows, absent } = planSync(sameRepo?.entries ?? [], linked.map((entry) => entry.path), mode);
                const persist = () => self.tx((tx) => tx.put(tracking, {
                  project, state: { scope, revision: config.revision, entries: [...rows.values()] },
                }), ctx);
                // Persist new registrations before effects so a refused make is retried, not lost to a new baseline.
                if (baseline || JSON.stringify(sameRepo?.entries) !== JSON.stringify([...rows.values()])) await persist();
                const pending = linked.filter((entry) => backfill || rows.get(entry.path)?.pending);
                if (pending.length > 0) {
                  const sessions = await projectSessions(project, ctx);
                  const folders = new Set<string>();
                  // Unknown locations must fail closed: do not create a duplicate when a matching session cannot be read.
                  for (const session of sessions) {
                    const { location: at } = await sessionPlacement(session.workspace, ctx);
                    if (at?.machine !== device) continue;
                    folders.add(normalizedFolder(at.folder) ?? at.folder);
                    const placed = await on.env.canonicalPath(at.folder, ctx);
                    if (placed.ok) folders.add(normalizedFolder(placed.value) ?? placed.value);
                    else if (placed.error.code !== "not_found" && placed.error.code !== "not_directory") throw placed.error;
                  }
                  for (const entry of pending) {
                    const tracked = rows.get(entry.path)!;
                    if (folders.has(normalizedFolder(entry.path) ?? entry.path)) {
                      tracked.pending = false;
                      await persist();
                      continue;
                    }
                    if (await checkoutState(git, entry, repo.common, ctx) !== "available") continue;
                    await requireOwner(actor, ctx);
                    const current = (await nearestDefaults(project, ctx)).location;
                    if (current?.kind !== "folder" || current.location.machine !== device || current.location.folder !== folder) break;
                    const parent = await ctx.get(Workspace, { workspace: project });
                    if (!parent.makeWorkspace) throw new Error("worktrees: cannot make sessions in this project");
                    const session = await parent.makeWorkspace({
                      kind: SessionWorkspace.name,
                      name: (entry.branch ?? entry.path.split(/[\\/]/u).at(-1) ?? "Worktree").slice(0, NAME_MAX),
                      input: { location: { kind: "folder", location: { machine: device, folder: entry.path } } },
                    }, ctx);
                    tracked.session = session.workspace;
                    tracked.pending = false;
                    created++;
                    await persist();
                  }
                }
                if (policy.archiveRemoved && !backfill && !baseline) {
                  const seenMissing = new Set<string>();
                  for (const entry of absent) {
                    const info = await on.env.fileInfo(entry.path, ctx);
                    if (info.ok || info.error.code !== "not_found") continue;
                    seenMissing.add(entry.path);
                    if (!missing.get(project)?.has(entry.path) || !entry.session) continue;
                    const sessions = await projectSessions(project, ctx);
                    const target = sessions.find((session) => session.workspace === entry.session);
                    if (target) {
                      if (!canArchive(target.presence)) continue;
                      await requireOwner(actor, ctx);
                      const current = (await nearestDefaults(project, ctx)).location;
                      if (current?.kind !== "folder" || current.location.machine !== device || current.location.folder !== folder) return false;
                      const fresh = await readRepository(git, folder, ctx);
                      if (fresh?.common !== repo.common) return false;
                      if (fresh.worktrees.some((worktree) => worktree.path === entry.path)) {
                        seenMissing.delete(entry.path);
                        continue;
                      }
                      const stillMissing = await on.env.fileInfo(entry.path, ctx);
                      if (stillMissing.ok || stillMissing.error.code !== "not_found") {
                        seenMissing.delete(entry.path);
                        continue;
                      }
                      const parent = await ctx.get(Workspace, { workspace: project });
                      if (!parent.archiveWorkspace) throw new Error("worktrees: cannot archive sessions in this project");
                      // Git and filesystem reads can take time. Re-read activity immediately before Roam's archive call.
                      const latest = (await projectSessions(project, ctx)).find((session) => session.workspace === target.workspace);
                      if (!latest || !canArchive(latest.presence)) continue;
                      const { location: at, busy } = await sessionPlacement(target.workspace, ctx, true);
                      if (busy || at?.machine !== device || normalizedFolder(at.folder) !== normalizedFolder(entry.path)) continue;
                      await parent.archiveWorkspace({ workspace: target.workspace, archived: true }, ctx);
                    }
                    rows.delete(entry.path);
                    await persist();
                  }
                  missing.set(project, seenMissing);
                  return true;
                }
                return false;
              }, withAbortSignal(signal, ctx), { principal: actor });
              if (!completed) missing.delete(project);
            } catch {
              missing.delete(project);
              ctx.abortSignal?.throwIfAborted();
              failed++;
            }
          }
          return { created, failed };
        }, context, { principal: actor });
      } catch (error) {
        if (!scopeReady) missing.clear();
        throw error;
      }
    }

    return {
      read: async (_args, ctx) => (await self.tx((tx) => tx.get(settings, only), ctx))?.policy ?? EMPTY,
      save: async ({ owner, policy }, ctx) => {
        if (sweeping) throw busy();
        sweeping = true;
        try {
          const selected = validated(policy);
          const change = await self.tx(async (tx) => {
            const current = await tx.get(settings, only);
            if (current?.owner === owner && JSON.stringify(current.policy) === JSON.stringify(selected)) return "none";
            const scopeChanged = !current || current.owner !== owner ||
              JSON.stringify({ ...current.policy, archiveRemoved: selected.archiveRemoved }) !== JSON.stringify(selected);
            const revision = (current?.revision ?? 0) + (scopeChanged ? 1 : 0);
            await tx.put(settings, { ...only, owner, revision, policy: selected });
            return scopeChanged ? "scope" : "archive";
          }, ctx);
          if (change !== "none") {
            missing.clear();
            if (selected.enabled && change === "scope") {
              // Establish the baseline before returning, so a checkout created right after Save is considered new.
              // Unreachable projects will take their baseline on their first successful poll.
              try {
                await scan({ backfill: false }, passContext(ctx));
              } catch {
                if (!ctx.abortSignal?.aborted) reportWarning("jbcode.worktrees: initial scan did not finish", ctx);
              }
            }
          }
          return selected;
        } finally {
          sweeping = false;
        }
      },
      sweep: async (args, ctx) => {
        if (sweeping) {
          if (args.backfill) throw busy();
          return { created: 0, failed: 0 };
        }
        sweeping = true;
        try {
          return await scan(args, passContext(ctx));
        } finally {
          sweeping = false;
        }
      },
    };
  });

  host.serve(SyncSettings, (_params, principal, _admitted, self) => {
    const store = self.get(SyncStore, {});
    return {
      read: (_args, ctx) => store.read({}, ctx),
      save: async (policy, ctx) => store.save({ owner: (await requireOwner(principal, ctx)).person, policy }, ctx),
      backfill: async (_args, ctx) => store.sweep({ backfill: true, requestedBy: (await requireOwner(principal, ctx)).person }, ctx),
    };
  }, {
    admit: (_params, principal, self) => {
      if (principal.kind !== "person") return self.derive([], () => NOT_OWNER);
      const allowed = self.get(OwnerAccess, { callerKey: callerKey(principal) }).owner;
      return self.derive([allowed], ([owner]) => owner ? OK : NOT_OWNER);
    },
  });

  contribute(host, worktreesPlugin.id("auto-sync"), (self) => {
    const store = self.get(SyncStore, {});
    self.open(async (ctx) => setInterval(() => {
      void store.sweep({ backfill: false }, ctx).then(({ failed }) => {
        if (failed > 0) reportWarning(`jbcode.worktrees: auto-sync could not fully scan ${failed} project(s)`, ctx);
      }, () => {
        if (!ctx.abortSignal?.aborted) reportWarning("jbcode.worktrees: auto-sync could not finish", ctx);
      });
    }, POLL_MS), (timer) => clearInterval(timer));
  });
}

async function requireOwner(principal: PiRoamPrincipal, ctx: Call): Promise<Person> {
  if (principal.kind !== "person" || !(await ctx.get(OwnerAccess, { callerKey: callerKey(principal) })).owner.value) {
    throw forbidden("worktrees: owner required", { message: messages.message("ownerRequired") });
  }
  return principal;
}

function passContext(ctx: Context): Context {
  const timeout = AbortSignal.timeout(PASS_MS);
  return withAbortSignal(ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout, ctx);
}

function busy() {
  return invalid("args", "worktrees: scan in progress", { message: messages.message("syncBusy") });
}

function validated(policy: SyncPolicy): SyncPolicy {
  function dirs(paths: readonly string[]) {
    return [...new Set(paths.map((path) => {
      const normalized = normalizedFolder(path);
      if (!normalized || /[\x00-\x1f\x7f]/u.test(path)) throw invalid("args", "worktrees: invalid directory", { message: messages.message("invalidDirectory") });
      return normalized;
    }))];
  }
  const include = dirs(policy.include);
  if (policy.enabled && include.length === 0) throw invalid("args", "worktrees: include required", { message: messages.message("includeRequired") });
  return { enabled: policy.enabled, archiveRemoved: policy.archiveRemoved, include, exclude: dirs(policy.exclude) };
}

async function canonicalPolicy(policy: SyncPolicy, env: ExecutionEnv, ctx: Call): Promise<SyncPolicy> {
  const expand = async (paths: readonly string[]) => {
    const found = [];
    for (const path of paths) {
      found.push(path);
      const placed = await env.canonicalPath(path, ctx);
      if (placed.ok) found.push(normalizedFolder(placed.value) ?? path);
      else if (placed.error.code !== "not_found" && placed.error.code !== "not_directory") throw placed.error;
    }
    return found;
  };
  return { enabled: policy.enabled, archiveRemoved: policy.archiveRemoved, include: await expand(policy.include), exclude: await expand(policy.exclude) };
}

async function readRows<T>(
  list: import("@earendil-works/pi-roam/v1").Watchable<{ rows: readonly T[]; moreAfter: boolean }>,
  more: () => Promise<unknown>, ctx: Call,
): Promise<readonly T[]> {
  const watching = await list.watch(ctx);
  try {
    let page = watching.value;
    while (page.moreAfter) {
      ctx.abortSignal?.throwIfAborted();
      const before = page;
      await more();
      page = await until(list, (next) => next.rows.length > before.rows.length || !next.moreAfter, ctx);
    }
    return page.rows;
  } finally {
    await watching.stop();
  }
}

async function projectSessions(project: WorkspaceId, ctx: Call) {
  const ref = await ctx.get(Workspace, { workspace: project });
  const children = await ref.children.watch(ctx);
  try {
    return children.value.rows.filter((row) => row.kind === SessionWorkspace.name);
  } finally {
    await children.stop();
  }
}

function canArchive(presence: Awaited<ReturnType<typeof projectSessions>>[number]["presence"]) {
  return presence.kind === "present" && presence.attention !== "working" &&
    presence.summary !== null && !checkValue(SessionSummary.schema, presence.summary) &&
    presence.summary.run !== "busy" && presence.summary.busy === 0;
}

async function sessionPlacement(workspace: WorkspaceId, ctx: Call, checkActivity = false) {
  const list = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
  const watching = await list.list.watch(ctx);
  try {
    const own = watching.value.rows.find((row) => row.from === null);
    const thing = own && idOf(AgentKind, own);
    if (!thing) throw new Error("worktrees: cannot resolve the session's agent");
    const agent = await ctx.get(AgentKind.contract, { workspace, thing });
    const settings = await agent.settings.watch(ctx);
    try {
      const conversations = checkActivity ? await agent.conversations.watch(ctx) : undefined;
      try {
        const main = settings.value.rows.find((row) => row.conversation === agent.main.value);
        return {
          location: main?.location === undefined ? agent.location.value : main.location,
          busy: conversations?.value.rows.some((row) => row.run.kind === "busy") ?? false,
        };
      } finally {
        await conversations?.stop();
      }
    } finally {
      await settings.stop();
    }
  } finally {
    await watching.stop();
  }
}
