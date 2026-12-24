import { arr, bool, int, lit, method, nul, obj, Server, str, union, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { LocationChoiceInput } from "@earendil-works/pi-roam/v1/sessions";
import { worktreesPlugin } from "./plugin.ts";

const Checkout = obj({
  path: str(),
  branch: union([str(), nul()]),
  head: union([str(), nul()]),
  primary: bool(),
  state: union([lit("available"), lit("missing"), lit("bare"), lit("unavailable")]),
  changes: union([obj({ staged: int(), unstaged: int(), untracked: int() }), nul()]),
});

export const ProjectWorktrees = worktreesPlugin.remote("project", {
  version: 1,
  params: { project: WorkspaceId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    list: method(obj({}), union([
      obj({ kind: lit("no-folder") }),
      obj({ kind: lit("not-repository") }),
      obj({ kind: lit("repository"), checkouts: arr(Checkout) }),
    ])),
    select: method(obj({ path: str() }), LocationChoiceInput),
  },
});
