import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import { countChanges, gitOn, inspectCheckouts, parseWorktrees, readRepository } from "../git.ts";

const platform = process.platform === "win32" ? "windows" : "posix";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("parses NUL-delimited Git records without splitting or trimming paths", () => {
  const rows = parseWorktrees("worktree /one\0bare\0\0worktree /other\nwith spaces \0HEAD abc\0detached\0locked reason\0\0");
  assert.deepEqual(rows, [
    { path: "/one", branch: null, head: null, primary: true, bare: true },
    { path: "/other\nwith spaces ", branch: null, head: "abc", primary: false, bare: false },
  ]);
  assert.deepEqual(countChanges("MM both\0 M a\nfile\0A  index\0?? untracked\0"), { staged: 2, unstaged: 2, untracked: 1 });
});

test("reads a real Git repository's checkouts, distinguishes missing/stale paths, and does not write its index", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "roam-worktrees-git-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const primary = join(folder, "primary");
  const linked = join(folder, "linked checkout");
  const missing = join(folder, "missing");
  const replaced = join(folder, "replaced");
  const detached = join(folder, "detached");
  const redirected = join(folder, "redirected");
  const nested = join(primary, "nested");
  git(folder, "init", "-b", "main", primary);
  await writeFile(join(primary, "tracked.txt"), "original\n");
  await writeFile(join(primary, ".gitattributes"), "*.txt filter=inspection\n");
  git(primary, "add", ".");
  git(primary, "-c", "user.name=Worktrees", "-c", "user.email=worktrees@example.test", "commit", "-m", "Initial");
  for (const [path, branch] of [[linked, "task/feature"], [missing, "gone"], [replaced, "replaced"]] as const) {
    git(primary, "worktree", "add", "-b", branch, path);
  }
  git(primary, "worktree", "add", "--detach", detached);
  git(primary, "worktree", "add", "-b", "redirected", redirected);
  await rm(redirected, { recursive: true });
  await symlink(linked, redirected, platform === "windows" ? "junction" : "dir");
  await rm(missing, { recursive: true });
  await rm(replaced, { recursive: true });
  git(folder, "init", replaced);
  await mkdir(nested);
  await writeFile(join(linked, "tracked.txt"), "staged\n");
  git(linked, "add", "tracked.txt");
  await writeFile(join(linked, "tracked.txt"), "unstaged and longer\n");
  await writeFile(join(linked, "untracked file"), "untracked\n");
  // A filter must not run during status. An invalid executable with required=true would make status fail if it did.
  git(primary, "config", "filter.inspection.clean", "exit 1");
  git(primary, "config", "filter.inspection.required", "true");
  const index = git(linked, "rev-parse", "--path-format=absolute", "--git-path", "index").trimEnd();
  const before = await readFile(index);
  const mtime = (await stat(index)).mtimeMs;
  const env = new NodeExecutionEnv({ cwd: folder });
  const reader = await gitOn(env, folder, platform, context);
  assert.equal(await readRepository(reader, folder, context), undefined);

  const repo = await readRepository(reader, nested, context);
  assert.ok(repo);
  const rows = await inspectCheckouts(repo, context);
  const byPath = new Map(rows.map((row) => [row.path, row]));
  assert.deepEqual(byPath.get(linked), {
    path: linked, branch: "task/feature", head: git(primary, "rev-parse", "HEAD").trim(), primary: false,
    state: "available", changes: { staged: 1, unstaged: 1, untracked: 1 },
  });
  assert.equal(byPath.get(primary)?.primary, true);
  assert.equal(byPath.get(missing)?.state, "missing");
  assert.equal(byPath.get(replaced)?.state, "unavailable");
  assert.equal(byPath.get(redirected)?.state, "unavailable");
  assert.equal(byPath.get(detached)?.branch, null);
  assert.equal(byPath.get(detached)?.state, "available");
  assert.deepEqual(await readFile(index), before);
  assert.equal((await stat(index)).mtimeMs, mtime);
});

test("reads a checkout's line endings as the user's Git does", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "roam-worktrees-eol-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const repo = join(folder, "repo");
  git(folder, "init", "-b", "main", repo);
  await writeFile(join(repo, "tracked.txt"), "one\ntwo\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Worktrees", "-c", "user.email=worktrees@example.test", "commit", "-m", "Initial");
  // Check the file out as CRLF, then touch it so status has to read its content again.
  await rm(join(repo, "tracked.txt"));
  git(repo, "-c", "core.autocrlf=true", "checkout", "--", "tracked.txt");
  assert.equal(await readFile(join(repo, "tracked.txt"), "utf8"), "one\r\ntwo\r\n");
  await utimes(join(repo, "tracked.txt"), 1, 1);
  await writeFile(join(folder, ".gitconfig"), "[core]\n\tautocrlf = true\n");
  const env = new NodeExecutionEnv({ cwd: folder });
  const reader = await gitOn(env, folder, platform, context);
  const found = await readRepository(reader, repo, context);
  assert.ok(found);
  const [row] = await inspectCheckouts(found, context);
  assert.deepEqual(row?.changes, { staged: 0, unstaged: 0, untracked: 0 });
});

test("uses Git from the machine PATH without inheriting Git overrides or running normalization filters", {
  skip: platform === "windows" && "This fixture uses POSIX executable lookup and sed.",
}, async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "roam-worktrees-path-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const repo = join(folder, "repo");
  const bin = join(folder, "bin");
  await mkdir(bin);
  const systemGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trimEnd();
  const customGit = join(bin, "git");
  await symlink(systemGit, customGit);
  git(folder, "init", "-b", "main", repo);
  await writeFile(join(repo, "tracked.txt"), "canonical\n");
  await writeFile(join(repo, ".gitattributes"), "*.txt filter=normalize\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Worktrees", "-c", "user.email=worktrees@example.test", "commit", "-m", "Initial");
  git(repo, "config", "filter.normalize.clean", "sed 's/hydration/canonical/'");
  const tracked = join(repo, "tracked.txt");
  await writeFile(tracked, "hydration\n");
  await utimes(tracked, 1, 1);
  assert.equal(git(repo, "--no-optional-locks", "status", "--porcelain"), "");

  const env = new NodeExecutionEnv({ cwd: folder, shellEnv: {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_DIR: join(folder, "invalid-git-dir"),
  } });
  const programs: string[] = [];
  const exec = env.exec.bind(env);
  t.mock.method(env, "exec", (...args: Parameters<typeof exec>) => {
    const [command] = args;
    assert.notEqual(typeof command, "string");
    programs.push(command[0]!);
    return exec(...args);
  });
  const reader = await gitOn(env, folder, platform, context);
  const result = await readRepository(reader, repo, context);
  assert.ok(result);
  const [primary] = await inspectCheckouts(result, context);
  // Ordinary Git runs the filter and is clean; Worktrees gives the raw unstaged count with a panel caveat.
  assert.deepEqual(primary?.changes, { staged: 0, unstaged: 1, untracked: 0 });
  assert.deepEqual(new Set(programs.slice(1)), new Set([customGit]));
});
