import { type Context, isFullPath, resolvedPath, withCancel } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";

export type Worktree = {
  path: string;
  branch: string | null;
  head: string | null;
  primary: boolean;
  bare: boolean;
};

type Changes = { staged: number; unstaged: number; untracked: number };
type State = "available" | "missing" | "bare" | "unavailable";

export function parseWorktrees(output: string, platform: "posix" | "windows" = "posix"): Worktree[] {
  return output.split("\0\0").flatMap((record) => {
    const [path, ...fields] = record.split("\0");
    if (!path?.startsWith("worktree ")) return [];
    const branch = fields.find((field) => field.startsWith("branch "))?.slice(7);
    return [{
      // Git for Windows prints `C:/…`; the machine's folders, and Roam's, are `C:\…`.
      path: platform === "windows" ? path.slice(9).replaceAll("/", "\\") : path.slice(9),
      branch: branch?.replace(/^refs\/heads\//u, "") ?? null,
      head: fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? null,
      primary: false,
      bare: fields.includes("bare"),
    }];
  }).map((entry, index) => ({ ...entry, primary: index === 0 }));
}

// `--no-renames` ensures exactly one record per path, even if its name contains a newline.
export function countChanges(output: string): Changes {
  const counts = { staged: 0, unstaged: 0, untracked: 0 };
  for (const record of output.split("\0")) {
    if (!record) continue;
    const [index, worktree] = record;
    if (index === "?" && worktree === "?") counts.untracked++;
    else {
      if (index !== " ") counts.staged++;
      if (worktree !== " ") counts.unstaged++;
    }
  }
  return counts;
}

export async function gitOn(env: ExecutionEnv, home: string, platform: "posix" | "windows", ctx: Context) {
  // Look up Git through the machine's PATH, not the server's. No project data is interpolated into the lookup.
  const command = platform === "windows" ? ["where.exe", "git"] : ["sh", "-c", "command -v git"];
  const found = await capture(env, command, { cwd: home }, ctx);
  const program = found.stdout.split(/\r?\n/u)[0];
  if (found.exit !== 0 || !program || !isFullPath(program)) throw new Error("Git could not be found on the project's machine.");
  return {
    env,
    platform,
    // The user's line-ending settings, without which a CRLF checkout (the Git for Windows default) reads as modified.
    // Reading configuration runs nothing; every other command stays isolated from it.
    lineEndings: async (cwd: string, context: Context) => {
      const config = await capture(env, [program, "config", "--null", "--get-regexp", "^core\\.(autocrlf|eol)$"], {
        cwd, inheritEnv: false, env: { LC_ALL: "C", HOME: home },
      }, context);
      // The last value of a key is the one in effect.
      const values = new Map(config.stdout.split("\0").filter(Boolean).map((entry) => entry.split("\n") as [string, string]));
      return [...values].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
    },
    run: (cwd: string, args: readonly string[], context: Context) => capture(env, [
      program, "--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args,
    ], {
      cwd,
      inheritEnv: false, // Only the lookup uses PATH; don't inherit a Git directory, worktree, config or index override.
      env: { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    }, context),
  };
}

type Git = Awaited<ReturnType<typeof gitOn>>;

export async function readRepository(git: Git, folder: string, ctx: Context) {
  const common = await commonDir(git, folder, ctx);
  if (common.exit !== 0 && /^fatal: not a git repository\b/u.test(common.stderr)) return undefined;
  requireSuccess(common);
  const result = await git.run(folder, ["worktree", "list", "--porcelain", "-z"], ctx);
  requireSuccess(result);
  return { git, common: common.stdout, worktrees: parseWorktrees(result.stdout, git.platform) };
}

export async function checkoutState(
  git: Git, entry: Worktree, common: string, ctx: Context,
): Promise<State> {
  if (entry.bare) return "bare";
  const path = await git.env.canonicalPath(entry.path, ctx);
  ctx.abortSignal?.throwIfAborted();
  if (!path.ok) return path.error.code === "not_found" || path.error.code === "not_directory" ? "missing" : "unavailable";
  // Git records a placed path. A once-valid path redirected by a later symlink is a stale registration.
  if (resolvedPath(entry.path, "") !== resolvedPath(path.value, "")) return "unavailable";
  const info = await git.env.fileInfo(path.value, ctx);
  ctx.abortSignal?.throwIfAborted();
  if (!info.ok) return info.error.code === "not_found" ? "missing" : "unavailable";
  if (info.value.kind !== "directory") return "missing";
  try {
    // A stale registration may now contain another repo or fall inside an enclosing repo. Neither is this checkout.
    const root = await git.run(entry.path, ["rev-parse", "--show-prefix"], ctx);
    if (root.exit !== 0 || root.stdout !== "\n") return "unavailable";
    const actual = await commonDir(git, entry.path, ctx);
    return actual.exit === 0 && actual.stdout === common ? "available" : "unavailable";
  } catch {
    ctx.abortSignal?.throwIfAborted();
    return "unavailable";
  }
}

export async function inspectCheckouts(
  repo: NonNullable<Awaited<ReturnType<typeof readRepository>>>, ctx: Context,
) {
  const checkouts = [];
  for (let offset = 0; offset < repo.worktrees.length; offset += 4) {
    checkouts.push(...await Promise.all(repo.worktrees.slice(offset, offset + 4).map(async (entry) => {
      const state = await checkoutState(repo.git, entry, repo.common, ctx);
      const changes = state === "available" ? await status(repo.git, entry.path, ctx) : null;
      return { path: entry.path, branch: entry.branch, head: entry.head, primary: entry.primary, state, changes };
    })));
  }
  return checkouts;
}

async function status(git: Git, cwd: string, ctx: Context): Promise<Changes | null> {
  try {
    // Status can run a configured clean/process filter. Neutralize every driver before reading dirty files.
    const config = await git.run(cwd, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."], ctx);
    if (config.exit !== 0 && (config.exit !== 1 || config.stderr || config.stdout)) return null;
    const drivers = new Set(config.stdout.split("\0").flatMap((key) => {
      const match = /^filter\.(.+)\.[^.]+$/su.exec(key);
      return match ? [match[1]!] : [];
    }));
    const overrides = [...drivers].flatMap((driver) => [
      "-c", `filter.${driver}.clean=`, "-c", `filter.${driver}.process=`, "-c", `filter.${driver}.required=false`,
    ]);
    const lineEndings = await git.lineEndings(cwd, ctx);
    // Report changes to submodule pointers without visiting their separate checkouts/configs.
    const result = await git.run(cwd, [
      ...lineEndings, ...overrides, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty",
    ], ctx);
    return result.exit === 0 ? countChanges(result.stdout) : null;
  } catch {
    ctx.abortSignal?.throwIfAborted();
    return null;
  }
}

function commonDir(git: Git, cwd: string, ctx: Context) {
  return git.run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], ctx);
}

function requireSuccess(result: { exit: number; stderr: string }) {
  if (result.exit !== 0) throw new Error(`Git could not read the project${result.stderr ? `: ${result.stderr.trim()}` : "."}`);
}

async function capture(
  env: ExecutionEnv, command: readonly string[], options: NonNullable<Parameters<ExecutionEnv["exec"]>[1]>, ctx: Context,
) {
  const run = withCancel(ctx);
  let stdout = "";
  let stderr = "";
  let cut = false;
  const result = await env.exec(command, {
    ...options,
    timeout: 15_000,
    onOutput: (text, _ctx, info) => {
      if (info.stream === "stderr") stderr = (stderr + text).slice(0, 1024);
      else if (!cut) {
        stdout += text;
        if (stdout.length > 1024 * 1024) {
          cut = true;
          run.cancel(new Error("Git output exceeded its limit."));
        }
      }
    },
  }, run.context);
  ctx.abortSignal?.throwIfAborted();
  if (cut) throw new Error("Git output exceeded its limit.");
  if (!result.ok) throw new Error(`Could not run Git: ${result.error.message}`);
  return { exit: result.value.exitCode, stdout, stderr };
}
