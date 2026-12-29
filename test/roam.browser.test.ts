import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, idOf, Workspace, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, DESKTOP, openPage, owner, person, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { ProjectWorktrees } from "../contract.ts";

const root = process.env.WORKTREES_DEMO_ROOT;
const plugin = fileURLToPath(new URL("../", import.meta.url));

// Pi Roam's own SSH plugin reports itself unavailable on Windows.
const unexpected = <T,>(errors: readonly T[]) =>
  errors.filter((entry) => (entry as { error?: { object?: string } }).error?.object !== "pi.ssh.access");

test("opens DEMO-1234 sessions under their original projects and shows their Changes", {
  skip: BROWSER_SKIP || (!root && "Set WORKTREES_DEMO_ROOT to the ACME checkout parent to run this test."),
  timeout: 30_000,
}, async () => {
  assert.ok(root);
  const page = await openPage({ plugins: [plugin], as: owner, viewport: DESKTOP }, context);
  try {
    const { browser, server } = page;
    const store = await thingsStore(server.host, context);
    const client = await server.client(page.as, context);
    const guest = await server.client(await person(server, { name: "No project access" }, context), context);
    for (const repo of ["acme-service", "acme-ui"]) {
      const path = await realpath(join(root, ".worktrees", repo, "DEMO-1234"));
      const { workspace: project } = await client.root(async (ctx): Promise<{ workspace: WorkspaceId }> => {
        const parent = await ctx.get(Workspace, { workspace: store.pi });
        return parent.makeWorkspace!({ name: repo, kind: Project.name, input: { folder: join(root, repo) } }, ctx);
      }, context);
      await assert.rejects(guest.root(async (ctx) => {
        const read = await ctx.get(ProjectWorktrees, { project });
        return read.list({}, ctx);
      }, context));
      await assert.rejects(client.root(async (ctx) => {
        const read = await ctx.get(ProjectWorktrees, { project });
        return read.select({ path: root }, ctx);
      }, context));

      await page.open(`/w/${store.pi}/${project}`);
      await browser.click(`button[data-coding-more][aria-label="Actions for ${repo}"]`);
      await browser.click('[data-coding-action="jbcode.worktrees.open"]');
      const panel = "[data-worktrees-panel]";
      await browser.wait(`document.querySelector(${JSON.stringify(panel)})?.textContent.includes(${JSON.stringify(path)})`);
      const index = await browser.evaluate<number>(`Array.from(document.querySelectorAll('${panel} li')).findIndex(row =>
        row.querySelector('code')?.textContent === ${JSON.stringify(path)} &&
        row.querySelector('strong')?.textContent === 'DEMO-1234')`);
      const summary = await browser.text(panel);
      assert.notEqual(index, -1, summary);
      assert.match(summary, /Unstaged status can differ from Git’s/u);
      await browser.click(`${panel} li:nth-child(${index + 1}) button`);
      await browser.wait(`!document.querySelector('${panel}') && location.pathname.startsWith('/w/${store.pi}/${project}/')`);

      const children = await store.children(project, context);
      assert.equal(children.length, 1);
      const [session] = children;
      assert.equal(session?.kind, SessionWorkspace.name);
      assert.equal(session?.parent, project);
      assert.ok(session);
      const agent = (await store.placesIn(session.workspace, context)).find((row) => row.kind === AgentKind.name);
      const thing = agent && idOf(AgentKind, agent);
      assert.ok(thing);
      await client.root(async (ctx) => {
        const ref = await ctx.get(AgentKind.contract, { workspace: session.workspace, thing });
        const location = await ref.location.watch(within("the session's folder", ctx));
        try {
          assert.equal(location.value?.folder, path);
        } finally {
          await location.stop();
        }
      }, context);

      await browser.click("[data-coding-add]");
      await browser.click('[data-coding-add-item="pi.vcs.changes"]');
      await browser.wait(`document.querySelector('[data-vcs-branch]')?.textContent.includes('DEMO-1234')`);
      assert.match(await browser.text("[data-vcs-branch]"), /DEMO-1234/u);
    }
    assert.deepEqual(await browser.leave(), []);
    assert.deepEqual(browser.errors, []);
  } finally {
    await page.close(context);
  }
});

test("opens Worktrees settings from This Pi and the project panel, saves, and backfills", {
  skip: BROWSER_SKIP,
  timeout: 30_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "worktrees-demo-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "trail-demo");
  const branch = "design-refresh";
  const checkout = join(root, branch);
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-b", "main");
  git("-c", "user.name=Worktrees", "-c", "user.email=worktrees@example.test", "commit", "--allow-empty", "-m", "Initial");
  git("worktree", "add", "-b", branch, checkout);
  await writeFile(join(checkout, "notes.md"), "# Demo design notes\n");
  const page = await openPage({ plugins: [plugin], as: owner, viewport: DESKTOP }, context);
  t.after(() => page.close(context));
  const { browser, server } = page;
  const store = await thingsStore(server.host, context);
  const client = await server.client(page.as, context);
  const { workspace: project } = await client.root(async (ctx) => (await ctx.get(Workspace, { workspace: store.pi }))
    .makeWorkspace!({ name: "Fixture", kind: Project.name, input: { folder: repo } }, ctx), context);
  await page.open(`/w/${store.pi}/${project}`);
  const panel = "[data-worktrees-settings]";
  await browser.click('[data-coding-pi-settings]');
  await browser.wait(`document.querySelector("[data-things-this-pi] [data-worktrees-settings-entry]") !== null`);
  await browser.evaluate(`document.querySelector("[data-things-this-pi] [data-worktrees-settings-entry]").click()`);
  await browser.wait(`document.querySelector('${panel} textarea[data-worktrees-include]') !== null`);
  await browser.click(`${panel} button[aria-label="Close"]`);
  await browser.wait(`document.querySelector('${panel}') === null`);
  await browser.click('[data-coding-pi-settings]');
  await browser.click('button[data-coding-more][aria-label="Actions for Fixture"]');
  await browser.click('[data-coding-action="jbcode.worktrees.open"]');
  if (process.env.WORKTREES_SHOT) {
    await browser.wait(`document.querySelector('[data-worktrees-panel]')?.textContent.includes(${JSON.stringify(branch)})`);
    await browser.screenshot(process.env.WORKTREES_SHOT);
  }
  await browser.click('[data-worktrees-panel] [data-open-worktrees-settings]');
  await browser.wait(`document.querySelector('${panel} textarea[data-worktrees-include]') !== null`);
  await browser.type(`${panel} textarea[data-worktrees-include]`, root);
  await browser.click(`${panel} [data-worktrees-switch]`);
  await browser.click(`${panel} [data-worktrees-save]`);
  await browser.wait(`document.querySelector('${panel}')?.textContent.includes('Worktrees settings saved.')`);
  assert.deepEqual(await store.children(project, context), []);
  await browser.click(`${panel} [data-worktrees-backfill]`);
  await browser.wait(`document.querySelector('${panel}')?.textContent.includes('Sessions created: 1.')`);
  assert.deepEqual((await store.children(project, context)).map((row) => row.name), [branch]);
  await browser.click(`${panel} [data-worktrees-backfill]`);
  await browser.wait(`document.querySelector('${panel}')?.textContent.includes('Sessions created: 0.')`);
  assert.deepEqual(await browser.leave(), []);
  assert.deepEqual(browser.errors, []);
  assert.deepEqual(unexpected(server.errors), []);
});
