import { Button, IconButton, Modal } from "@earendil-works/elanor-react";
import { defineFacet, mayMake, sessionOf, Translations, withAbortSignal, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  CallSplitIcon, CloseIcon, ErrorLine, RefreshIcon, useAction, useHeld, useLinks, useMe, useMessages, useWatch, useWorkspace,
  type Held, type RouteShape,
} from "@earendil-works/pi-roam/v1/web";
import { CodingRailActions } from "@earendil-works/pi-roam/v1/web/coding";
import {
  CommandScopeProvider, modalRouteView, openModalRoute, useOverlayCommandScope, type ModalRouteProps,
} from "@earendil-works/pi-roam/v1/web/kit";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ProjectWorktrees } from "./contract.ts";
import { messages } from "./messages.ts";
import { worktreesPlugin } from "./plugin.ts";
import { openSyncSettings, registerSyncSettings } from "./sync-web.tsx";
import styles from "./web.module.css";

const WorktreesModal = worktreesPlugin.modalRoute("worktrees");
const route: RouteShape<WorkspaceId> = {
  parse: ([id, ...rest]) => id && rest.length === 0 ? { value: id as WorkspaceId, inner: [] } : undefined,
  format: (project) => [project],
};

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  registerSyncSettings(self);
  self.contribute(CodingRailActions, [{
    id: "jbcode.worktrees.open",
    title: messages.message("title"),
    icon: CallSplitIcon,
    order: 75,
    appliesTo: (row) => row.kind === "workspace" && row.workspaceKind === Project.name && row.presence.kind === "present",
    run: async (row) => {
      if (row.kind === "workspace") openModalRoute(WorktreesModal, route.format(row.workspace));
    },
  }]);
  modalRouteView(self, { id: WorktreesModal, route, component: WorktreesPanel });
});

function WorktreesPanel({ route: { value: project }, close }: ModalRouteProps<WorkspaceId>) {
  const { t } = useMessages(messages);
  const scope = useOverlayCommandScope();
  const me = useMe();
  return (
    <Modal.Root open onOpenChange={(open) => { if (!open) close(); }}>
      <Modal.Portal>
        <Modal.Backdrop variant="blur" />
        <Modal.Viewport>
          <Modal.Popup className={styles.panel} ref={scope.ref} data-worktrees-panel="">
            <CommandScopeProvider scope={scope}>
              <header className={styles.header}>
                <Modal.Title>{t("title")}</Modal.Title>
                <Modal.Close render={<IconButton aria-label={t("close")} />}>
                  <CloseIcon />
                </Modal.Close>
              </header>
              <Modal.Description className={styles.description}>{t("description")}</Modal.Description>
              {me?.kind === "person" && me.owner && (
                <div className={styles.toolbar}>
                  <Button data-open-worktrees-settings="" hierarchy="tertiary" onClick={openSyncSettings}>{t("syncSettings")}</Button>
                </div>
              )}
              <ProjectCheckouts key={project} project={project} />
            </CommandScopeProvider>
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}

type ProjectReference = Held<typeof ProjectWorktrees, readonly []>["plain"];
type WorktreeList = Awaited<ReturnType<ProjectReference["list"]>>;

function ProjectCheckouts({ project }: { project: WorkspaceId }) {
  const { t } = useMessages(messages);
  const listing = useHeld(ProjectWorktrees, { project }, []);
  const workspace = useWorkspace(project, []);
  const make = workspace.kind === "ready" ? workspace.held.can.make : undefined;
  const makes = useWatch(workspace.kind === "ready" ? workspace.held.can.present?.makes : undefined);
  const canMake = make !== undefined && makes !== undefined && mayMake(makes, SessionWorkspace);
  const plain = listing.kind === "ready" ? listing.held.plain : undefined;
  const load = useAction(listing.kind === "ready" ? listing.held : undefined);
  const create = useAction(make);
  const links = useLinks();
  const [result, setResult] = useState<WorktreeList>();
  const [refresh, setRefresh] = useState(0);
  const lifetime = useRef<AbortController>(null);
  const ready = plain !== undefined;

  const read = useEffectEvent(async (signal: AbortSignal) => {
    if (!plain) return;
    const reply = await load.overlap((ctx) => plain.list({}, withAbortSignal(signal, ctx)));
    if (!signal.aborted) setResult(reply.kind === "done" ? reply.value : undefined);
  });
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void read(controller.signal);
    return () => controller.abort();
  }, [ready, refresh]);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  async function newSession(path: string) {
    const signal = lifetime.current?.signal;
    if (!plain || !make || !canMake || !signal) return;
    const reply = await create.run(async (context) => {
      const ctx = withAbortSignal(signal, context);
      const location = await plain.select({ path }, ctx);
      signal.throwIfAborted();
      // Make on the project, not on a new project or on Pi. Leave model/privacy to the project's session defaults.
      return make.makeWorkspace({
        kind: SessionWorkspace.name,
        name: t("newSession"),
        input: { location, nameFromFirstMessage: true },
      }, ctx);
    });
    if (!signal.aborted && reply.kind === "done") {
      links.open({ kind: "workspace", workspace: sessionOf(reply.value.workspace) });
    }
  }

  if (listing.kind === "failed") return <ErrorLine text={listing.error} />;
  if (listing.kind === "unavailable") return <p role="status">{t("unavailable")}</p>;

  return (
    <>
      <div className={styles.toolbar}>
        <Button hierarchy="tertiary" iconStart={<RefreshIcon />} disabled={!ready || load.pending || create.pending}
          onClick={() => setRefresh((n) => n + 1)}>{t("refresh")}</Button>
      </div>
      <ErrorLine text={load.error} />
      <ErrorLine text={create.error} />
      {!result && !load.error && <p role="status">{t("loading")}</p>}
      {result?.kind === "no-folder" && <p role="status">{t("noFolder")}</p>}
      {result?.kind === "not-repository" && <p role="status">{t("notRepository")}</p>}
      {result?.kind === "repository" && (result.checkouts.length === 0 ? <p role="status">{t("empty")}</p> : (
        <ul className={styles.list} aria-busy={load.pending}>
          {result.checkouts.map((checkout) => {
            const { path, branch, head, primary, state, changes } = checkout;
            const title = state === "bare" ? t("bare") : branch ?? `${t("detached")}${head ? ` · ${head.slice(0, 8)}` : ""}`;
            return (
              <li className={styles.checkout} key={path}>
                <div className={styles.details}>
                  <div className={styles.title}><strong>{title}</strong>{primary && <span>{t("primary")}</span>}</div>
                  <code className={styles.path}>{path}</code>
                  <div className={styles.status} data-state={state}>
                    {state === "missing" ? t("missing") : state === "unavailable" ? t("unreadable") : state === "bare" ? null :
                      changes === null ? t("statusUnavailable") : changes.staged || changes.unstaged || changes.untracked ? (
                        <><span>{t("staged", changes.staged)}</span><span>{t("unstaged", changes.unstaged)}</span><span>{t("untracked", changes.untracked)}</span></>
                      ) : t("clean")}
                  </div>
                </div>
                {state === "available" && canMake && (
                  <Button hierarchy="secondary" disabled={load.pending || create.pending} onClick={() => void newSession(path)}>
                    {t("newSession")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ))}
      {result?.kind === "repository" && result.checkouts.length > 0 && <p className={styles.note}>{t("filterNote")}</p>}
    </>
  );
}
