# Worktrees

In Roam’s Coding rail, open a project’s **⋯ → Worktrees**. The panel reads Git’s worktree registry on the machine of that project’s default working folder. Worktrees made by Herdr, Roam, or `git worktree add` appear in the same list, even when their folders are outside the project directory. The primary checkout is labelled separately. Non-Git projects show an empty state.

Each checkout shows its branch (or detached HEAD), path, and counts of staged, unstaged, and untracked paths. A path can count as both staged and unstaged; a rename counts as a deletion and an addition. Submodule pointer changes count, but changes inside a submodule’s working copy do not. Git content filters are not run, so unstaged counts and the Clean label can differ from ordinary Git status in filtered repositories. Status is a snapshot: use **Refresh** to read again. Missing, bare, and invalid checkouts cannot start a session. If only Git status fails, you can still start a session.

**New session** opens a regular session directly under the selected project. The session uses the checkout’s folder instead of the project’s default folder and keeps the normal model and sharing defaults. Open Roam’s **Changes** pane to review that checkout; it uses the built-in Version control and Git plugins. Worktrees itself does not create, prune, lock, or modify Git worktrees or refresh their indexes on disk.

Roam must allow you to use the project’s machine to see the list and to make sessions in the project to start one. Git must be installed on the project machine.

## Auto-sync (optional)

As the Pi owner, open **Settings → This Pi → Worktrees** (or **Worktrees settings** from a project’s Worktrees panel). Turn on **Auto-sync sessions**, enter absolute include and exclude directories, one per line, and save. For example, include `/home/jb/code` and exclude `/home/jb/code/harness-tools`. An include matches a Coding project's default folder or any folder below it. Exclusions take priority. The checkout itself can be outside the included directories. Only existing Coding projects on **This device** are scanned.

Worktrees auto-sync checks about every 30 seconds. It starts tracking a project on the first successful scan and creates sessions for newly registered linked worktrees, without starting a model. Click **Create sessions for existing worktrees** to backfill the current scope. If a project already has a session at that checkout, auto-sync leaves it alone. Editing the scope or turning auto-sync off and on takes a new baseline.

**Archive sessions for removed worktrees (best effort)** is a separate switch, off by default. When enabled, after Git stops listing a checkout and its folder is gone for two successful scans, Worktrees can archive its own idle session if it is still in the original project and folder. It never archives manually started sessions, and a failed scan is not evidence of removal. Roam 1.10 does not offer an atomic “archive only if still idle and at this folder” operation. Worktrees rechecks both just before invoking the native archive action, but a turn or folder change started at that instant can race it. Archived sessions can be restored using Roam’s archive.

## Setup

Requires Pi Roam 1.10. When ready to install, run from the repository root:

```sh
pi-roam plugin install "$PWD/roam-plugins/worktrees"
```

To disable the plugin: `pi-roam plugin off jbcode.worktrees`. Existing sessions remain in their original projects and retain their working folders.

## Verify locally

From this plugin’s folder, with Pi Roam 1.10 available in `node_modules`, run `npm test` and `pi-roam plugin check .`. Use `tsc -p tsconfig.json` with TypeScript available on your path.

Use Node 26 for the integration tests. Run the optional browser checks with Node 26 and Chromium. It starts a disposable Roam server; it does not install the plugin into an existing instance or write to ACME checkouts.

```sh
WORKTREES_DEMO_ROOT="$HOME/code" CHROMIUM_BIN="$(command -v chromium)" \
  PI_ROAM_BROWSER_TESTS=1 npm run test:browser
```
