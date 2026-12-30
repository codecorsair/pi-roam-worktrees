# Releasing

The origin is `git.jb.codes/jb/pi-roam-worktrees`; [`codecorsair/pi-roam-worktrees`](https://github.com/codecorsair/pi-roam-worktrees) on GitHub is its push mirror. Commit and push to Gitea only.

1. Bump `package.json` and `plugin.json` (keep them equal). Push to `main`.
2. Gitea CI (`.gitea/workflows/ci.yml`) tests and packs. If npm lacks the version, it pushes the tag `v<version>`.
3. The mirror carries the tag to GitHub, where `.github/workflows/publish.yml` builds it again and stages it on npm through trusted publishing.
4. Approve the staged package on npmjs.com with 2FA.

If staging fails, fix the cause and rerun the GitHub run. If the tag itself is wrong, delete it on Gitea and push again. A manual run of **Publish** builds and packs without staging.

## One-time npm setup

For each package this repository publishes, its trusted publisher on npmjs.com is: GitHub Actions, user `codecorsair`, repository `pi-roam-worktrees`, workflow `publish.yml`, no environment, **stage only**. npm expects a first publish within two days of setting it up.
