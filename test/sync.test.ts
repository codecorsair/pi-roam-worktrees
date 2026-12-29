import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, epochNow, idOf, type WorkspaceId, Workspace } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { AgentKind, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { SyncSettings } from "../sync-contract.ts";
import { inScope, normalizedFolder, planSync } from "../sync-plan.ts";
import { SyncStore } from "../sync-server.ts";

const plugin = fileURLToPath(new URL("../", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

function init(path: string) {
  git(path, "init", "-b", "main");
  git(path, "-c", "user.name=Worktrees", "-c", "user.email=worktrees@example.test", "commit", "--allow-empty", "-m", "Initial");
}

function add(repo: string, path: string, branch: string) {
  git(repo, "worktree", "add", "-b", branch, path);
  return path;
}

// Pi Roam's own SSH plugin reports itself unavailable on Windows.
const unexpected = <T,>(errors: readonly T[]) =>
  errors.filter((entry) => (entry as { error?: { object?: string } }).error?.object !== "pi.ssh.access");

test("scope respects directory boundaries and exclusions; baseline never claims sessions", () => {
  const policy = { enabled: true, archiveRemoved: false, include: ["/code/acme"], exclude: ["/code/acme/harness"] };
  assert.equal(normalizedFolder("/code/acme/../acme/"), "/code/acme");
  assert.equal(inScope(["/code/acme"], policy), true);
  assert.equal(inScope(["/code/acme/ui"], policy), true);
  assert.equal(inScope(["/code/acme-other"], policy), false);
  assert.equal(inScope(["/code/acme/harness/local"], policy), false);
  assert.equal(inScope(["/code/acme/harness-tools"], policy), true);
  assert.equal(inScope(["/code/acme/ui"], { ...policy, enabled: false }), false);

  const baseline = planSync([], ["existing"], "baseline");
  assert.equal(baseline.rows.get("existing")?.pending, false);
  const previous = [...baseline.rows.values()];
  assert.equal(planSync(previous, ["existing", "new"], "poll").rows.get("new")?.pending, true);
  assert.equal(planSync(previous, ["existing"], "backfill").rows.get("existing")?.pending, true);
  assert.deepEqual(planSync(previous, [], "poll").absent, []);
});

test("auto-sync scopes Roam projects, deduplicates by folder, and archives only its idle sessions", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "roam-auto-sync-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const included = join(root, "code");
  const repo = join(included, "acme");
  const excluded = join(included, "harness");
  const other = join(root, "outside");
  for (const path of [repo, excluded, other]) {
    await mkdir(path, { recursive: true });
    init(path);
  }
  add(repo, join(root, "existing"), "existing");
  add(excluded, join(root, "excluded-checkout"), "excluded");
  add(other, join(root, "outside-checkout"), "outside");
  const server = await testServer({ plugins: [plugin] }, context);
  t.after(() => server.close(context));
  const as = await owner(server, context);
  const store = await thingsStore(server.host, context);
  const client = await server.client(as, context);
  const guest = await server.client(await person(server, { name: "No owner access" }, context), context);
  const createProject = (folder: string, name = folder.split(/[\\/]/u).at(-1)!) => client.root(async (ctx): Promise<WorkspaceId> => {
    const parent = await ctx.get(Workspace, { workspace: store.pi });
    const made = await parent.makeWorkspace!({ kind: Project.name, name, input: { folder } }, ctx);
    return made.workspace;
  }, context);
  // SelectionList starts at 50 rows. Keep the matching project on the second page.
  for (let index = 0; index < 51; index++) await createProject(excluded, `Excluded fixture ${index}`);
  const project = await createProject(repo);
  const excludedProject = await createProject(excluded);
  const otherProject = await createProject(other);
  const poll = () => server.host.root(async (ctx) => (await ctx.get(SyncStore, {})).sweep({ backfill: false }, ctx), context);
  const backfill = () => client.root(async (ctx) => (await ctx.get(SyncSettings, {})).backfill({}, ctx), context);
  const configure = (enabled: boolean, archiveRemoved = false) => client.root(async (ctx) => (await ctx.get(SyncSettings, {}))
    .save({ enabled, archiveRemoved, include: [included], exclude: [excluded] }, ctx), context);
  const sessions = () => store.children(project, context);
  await assert.rejects(guest.root(async (ctx) => (await ctx.get(SyncSettings, {})).read({}, ctx), context));
  await assert.rejects(backfill());
  await configure(true);
  assert.deepEqual(await poll(), { created: 0, failed: 0 });
  assert.deepEqual(await sessions(), []);

  const manual = add(repo, join(root, "manual"), "manual");
  const created = add(repo, join(root, "created"), "task/new");
  const machine = await client.root(async (ctx) => {
    const { ProjectWorktrees } = await import("../contract.ts");
    const location = await (await ctx.get(ProjectWorktrees, { project })).select({ path: manual }, ctx);
    assert.equal(location.kind, "folder");
    return location.location.machine;
  }, context);
  const alias = join(root, "manual-alias");
  await symlink(manual, alias, "dir");
  const manualSession = await client.root(async (ctx) => (await ctx.get(Workspace, { workspace: project })).makeWorkspace!({
    kind: SessionWorkspace.name, name: "Manually renamed", input: { location: { kind: "folder", location: { machine, folder: alias } } },
  }, ctx), context);
  assert.deepEqual(await poll(), { created: 1, failed: 0 });
  assert.deepEqual(await poll(), { created: 0, failed: 0 });
  const auto = (await sessions()).find((row) => row.name === "task/new");
  assert.ok(auto);
  const a = (await store.placesIn(auto.workspace, context)).find((row) => row.kind === AgentKind.name);
  const thing = a && idOf(AgentKind, a);
  assert.ok(thing);
  await client.root(async (ctx) => {
    const agent = await ctx.get(AgentKind.contract, { workspace: auto.workspace, thing });
    assert.equal(agent.location.value?.folder, created);
  }, context);

  assert.deepEqual(await backfill(), { created: 1, failed: 0 });
  assert.deepEqual(await backfill(), { created: 0, failed: 0 });
  assert.deepEqual(await store.children(excludedProject, context), []);
  assert.deepEqual(await store.children(otherProject, context), []);

  // A recorded session moved to another project does not satisfy an explicit backfill.
  const movedSession = (await sessions()).find((row) => row.name === "existing");
  assert.ok(movedSession);
  await client.root(async (ctx) => (await ctx.get(Workspace, { workspace: project })).moveWorkspace!({
    workspace: movedSession.workspace, to: otherProject,
  }, ctx), context);
  assert.deepEqual(await backfill(), { created: 1, failed: 0 });
  assert.equal((await store.workspace(movedSession.workspace, context))?.archivedAt, 0);

  // Missing but still registered is not removal. Do not archive even after multiple reads.
  await rm(created, { recursive: true });
  await poll();
  await poll();
  assert.equal((await store.workspace(auto.workspace, context))?.archivedAt, 0);
  git(repo, "worktree", "prune", "--expire", "now");
  git(repo, "worktree", "remove", manual);
  await poll();
  await poll();
  assert.equal((await store.workspace(auto.workspace, context))?.archivedAt, 0, "automatic archival is off by default");
  add(repo, join(root, "archive-toggle"), "archive-toggle");
  await configure(true, true);
  assert.deepEqual(await poll(), { created: 1, failed: 0 }, "changing archival does not reset the creation baseline");
  await store.setFacts({ row: auto.workspace, kind: SessionWorkspace.name, touchedAt: epochNow(), attention: "working", summary: { run: "busy", busy: 1, answeredAt: 0, main: ROOT_MAIN } }, context);
  await poll();
  await poll();
  assert.equal((await store.workspace(auto.workspace, context))?.archivedAt, 0);
  await store.setFacts({ row: auto.workspace, kind: SessionWorkspace.name, touchedAt: epochNow(), attention: "none", summary: { run: "idle", busy: 0, answeredAt: 0, main: ROOT_MAIN } }, context);
  // An unavailable project invalidates both prior observations.
  const moved = `${repo}-offline`;
  await rename(repo, moved);
  assert.deepEqual(await poll(), { created: 0, failed: 1 });
  await rename(moved, repo);
  assert.deepEqual(await poll(), { created: 0, failed: 0 });
  assert.equal((await store.workspace(auto.workspace, context))?.archivedAt, 0);
  assert.deepEqual(await poll(), { created: 0, failed: 0 });
  assert.ok((await store.workspace(auto.workspace, context))?.archivedAt);
  assert.equal((await store.workspace(manualSession.workspace, context))?.archivedAt, 0);
  assert.equal((await sessions()).find((row) => row.name === "existing")?.archivedAt, 0);

  // Validate that the scheduler actually runs with no page or explicit sync RPC after checkout creation.
  add(repo, join(root, "scheduled"), "scheduled");
  for (let i = 0; i < 34 && !(await sessions()).some((row) => row.name === "scheduled"); i++) await delay(1_000);
  assert.ok((await sessions()).some((row) => row.name === "scheduled"));
  await configure(false);
  assert.deepEqual(unexpected(server.errors), []);
});
