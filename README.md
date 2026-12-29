# Worktrees for Pi Roam

Start a Roam session in an existing Git worktree without switching your main checkout or creating a second project. The **Worktrees** panel shows each checkout’s branch, path, and working-copy status. Roam can optionally create sessions automatically when new linked worktrees appear.

![The Worktrees panel for a demo project, listing its primary checkout and a linked worktree with a New session action](https://cdn.jsdelivr.net/npm/@jbcode/pi-roam-worktrees@0.2.2/media/worktrees.png)

## Install

Requires Pi Roam 1.10 or later in the 1.x series. Git must be installed on the project’s machine. On the Roam host:

Tested with Pi Roam hosts on Linux, macOS (Apple silicon) and Windows. Pi Roam’s own Windows support is still in progress. On Windows, Git for Windows must be on `PATH`; your `core.autocrlf` and `core.eol` settings are respected when counting changes.

```sh
pi-roam plugin install npm:@jbcode/pi-roam-worktrees
```

You can also paste `npm:@jbcode/pi-roam-worktrees` into **Add plugin** on Roam’s Plugins page.

### Quick install with your agent

Paste into a Roam chat:

> Install `npm:@jbcode/pi-roam-worktrees` on this Pi from the public npm registry and verify that `jbcode.worktrees` is loaded. Report any permission, dependency, or restart requirement. Leave optional auto-sync and auto-archive settings unchanged.

For agents: use `pi__control__plugins__install` with `source: "npm:@jbcode/pi-roam-worktrees"` if available. Otherwise, on the target Pi’s host, run `pi-roam plugin install npm:@jbcode/pi-roam-worktrees --yes` after the user explicitly requests installation. Check the result with `pi__control__plugins__list` or `pi-roam plugin list --json`. If the install is blocked, report what needs attention rather than changing the Pi’s settings.

## Start a session in a worktree

1. In **Coding**, find your project and open **⋯ → Worktrees**.
2. Select **New session** on the checkout you want. The session stays under the same project and uses that checkout as its working folder, with the project’s normal model and sharing defaults.
3. Open Roam’s built-in **Changes** pane if you want to review changes in that checkout.

The panel reads Git’s worktree registry on the machine that owns the project’s default working folder. It lists all registered checkouts, including those outside the project directory. You need access to use the project’s machine to list worktrees and permission to create sessions in the project to start one. Worktrees does not create, lock, modify, or prune Git checkouts.

### Read the status counts

The counts are a snapshot: select **Refresh** to update them. A path can be both staged and unstaged, and a rename counts as a deletion plus an addition. Submodule pointer changes count, but edits inside the submodule do not. Git content filters are not run (line-ending settings still apply), so the counts and **Clean** label can differ from `git status` in filtered repositories. Missing, bare, and invalid checkouts can’t start a session; a failure to read only the status doesn’t prevent starting one.

## Auto-sync sessions (optional)

As the Pi owner, go to **Settings → This Pi → Worktrees**, or open **Worktrees settings** from the panel. Turn on **Auto-sync sessions**, enter absolute include and exclude directories (one per line), and save. For example, include `/path/to/projects` and exclude `/path/to/projects/experiments`. This matches the default folders of existing Coding projects on **This device**. Exclusion takes priority; a linked checkout itself may live outside the included paths.

- Auto-sync checks about every 30 seconds. The first successful scan sets a baseline; later scans create sessions for newly registered linked worktrees without starting a model. To include worktrees already present, select **Create sessions for existing worktrees**.
- Auto-sync leaves a checkout alone if the project already has a session there. Changing the scope or toggling auto-sync takes a new baseline.
- **Archive sessions for removed worktrees** is separate and off by default. After two successful scans showing that Git no longer lists a checkout and its folder is gone, Worktrees can archive an idle session that it created and that still belongs to the original project and path. It never archives manually started sessions. This is best effort: a session can become active or move just after the last check. You can restore archived sessions from Roam’s archive.

To disable: `pi-roam plugin off jbcode.worktrees`. Existing sessions and their working folders stay in place.

MIT license.
