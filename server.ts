import { allow, defineFacet, deny, forbidden, invalid } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerOfPrincipal, givesTo, Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { checkMachine, machineAnswer, MachineConnections, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { ProjectWorktrees } from "./contract.ts";
import { checkoutState, gitOn, inspectCheckouts, readRepository } from "./git.ts";
import { messages } from "./messages.ts";
import { serveAutoSync } from "./sync-server.ts";

const PRESENT = allow({});
const NOT_HERE = deny("worktrees: not present in a Coding project", messages.message("unavailable"));

export default defineFacet((host) => {
  serveAutoSync(host);
  host.serve(ProjectWorktrees, ({ project }, principal, _admitted, self) => {
    const caller = callerOfPrincipal(principal);
    const things = self.get(Things, {});
    const keep = self.registry(MachineConnections);

    const repository = async (ctx: Parameters<typeof nearestDefaults>[1]) => {
      const { location } = await nearestDefaults(project, ctx);
      if (location?.kind !== "folder") return { kind: "no-folder" } as const;
      const { machine, folder } = location.location;
      // Worktrees can live anywhere on the machine. Read-only machine access to the project's folder is not enough.
      checkMachine(machine, caller, await machineAnswer(things, project, machine, caller, ctx));
      const on = await reachMachine(things, keep.value, project, machine, ctx);
      if (!on) throw forbidden("worktrees: project machine unavailable", { message: messages.message("machineUnavailable") });
      const repo = await gitOn(on.env, on.home, on.platform, ctx)
        .then((git) => readRepository(git, folder, ctx))
        .catch((error: unknown) => {
          ctx.abortSignal?.throwIfAborted();
          const why = error instanceof Error ? error.message : String(error);
          throw invalid("args", why, { message: messages.message("readFailed", why) });
        });
      if (!repo) return { kind: "not-repository" } as const;
      return { kind: "repository", machine, repo } as const;
    };

    return {
      list: async (_args, ctx) => {
        const found = await repository(ctx);
        if (found.kind !== "repository") return found;
        return { kind: "repository", checkouts: await inspectCheckouts(found.repo, ctx) };
      },
      select: async ({ path }, ctx) => {
        const found = await repository(ctx);
        if (found.kind === "repository") {
          const entry = found.repo.worktrees.find((worktree) => worktree.path === path);
          if (entry && await checkoutState(found.repo.git, entry, found.repo.common, ctx) === "available") {
            return { kind: "folder", location: { machine: found.machine, folder: entry.path } };
          }
        }
        throw invalid("args", "worktrees: checkout is no longer available", { message: messages.message("noLongerAvailable") });
      },
    };
  }, {
    admit: ({ project }, principal, self) => {
      if (principal.kind !== "person") return self.derive([], () => NOT_HERE);
      const answers = givesTo(self, project, callerOfPrincipal(principal));
      const kind = self.get(WorkspaceKindOf, { workspace: project }).kind;
      return self.derive([answers, kind], ([given, kindName]) =>
        kindName === Project.name && Object.hasOwn(given, project) ? PRESENT : NOT_HERE,
      );
    },
  });
});
