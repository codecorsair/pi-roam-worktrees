import { Button, Field, IconButton, Modal, Stack, TextArea } from "@earendil-works/elanor-react";
import { type FacetSelf, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { CallSplitIcon, ValueRow, CloseIcon, ErrorLine, PiSettings, RowList, SwitchRow, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { CommandScopeProvider, modalRouteView, openModalRoute, useModalRouteHref, useOverlayCommandScope, type ModalRouteProps } from "@earendil-works/pi-roam/v1/web/kit";
import { useEffect, useEffectEvent, useState } from "react";
import { messages } from "./messages.ts";
import { worktreesPlugin } from "./plugin.ts";
import { type SyncPolicy, SyncSettings } from "./sync-contract.ts";
import styles from "./web.module.css";

const SettingsModal = worktreesPlugin.modalRoute("settings");

export function openSyncSettings() {
  openModalRoute(SettingsModal);
}

export function registerSyncSettings(self: FacetSelf) {
  self.contribute(PiSettings, [{ slot: "this-pi", part: worktreesPlugin.id("settings"), order: 25, component: SettingsEntry }]);
  modalRouteView(self, { id: SettingsModal, component: SettingsPanel });
}

function SettingsEntry() {
  const { t } = useMessages(messages);
  const href = useModalRouteHref();
  return <ValueRow data={{ "data-worktrees-settings-entry": "" }} Icon={CallSplitIcon} label={t("title")} href={href(SettingsModal)} />;
}

function SettingsPanel({ close }: ModalRouteProps) {
  const { t } = useMessages(messages);
  const scope = useOverlayCommandScope();
  return (
    <Modal.Root open onOpenChange={(open) => { if (!open) close(); }}>
      <Modal.Portal>
        <Modal.Backdrop variant="blur" />
        <Modal.Viewport>
          <Modal.Popup className={styles.panel} ref={scope.ref} data-worktrees-settings="">
            <CommandScopeProvider scope={scope}>
              <header className={styles.header}>
                <Modal.Title>{t("syncSettings")}</Modal.Title>
                <Modal.Close render={<IconButton aria-label={t("close")} />}><CloseIcon /></Modal.Close>
              </header>
              <Modal.Description className={styles.description}>{t("syncDescription")}</Modal.Description>
              <SettingsForm />
            </CommandScopeProvider>
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}

const lines = (text: string) => text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);

function SettingsForm() {
  const { t } = useMessages(messages);
  const hold = useHeld(SyncSettings, {}, []);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const ready = held !== undefined;
  const action = useAction(held);
  const [saved, setSaved] = useState<SyncPolicy>();
  const [enabled, setEnabled] = useState(false);
  const [archiveRemoved, setArchiveRemoved] = useState(false);
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const [note, setNote] = useState("");
  const [retry, setRetry] = useState(0);

  const fromPolicy = (policy: SyncPolicy) => {
    setSaved(policy);
    setEnabled(policy.enabled);
    setArchiveRemoved(policy.archiveRemoved);
    setInclude(policy.include.join("\n"));
    setExclude(policy.exclude.join("\n"));
  };
  const load = useEffectEvent(async (signal: AbortSignal) => {
    if (!held) return;
    const result = await action.overlap((ctx) => held.plain.read({}, withAbortSignal(signal, ctx)));
    if (result.kind === "done" && !signal.aborted) fromPolicy(result.value);
  });
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [ready, retry]);

  if (hold.kind === "unavailable") return <p role="status">{t("ownerRequired")}</p>;
  if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
  if (!saved || !held) return action.error ? (
    <><ErrorLine text={action.error} /><Button hierarchy="secondary" onClick={() => setRetry((n) => n + 1)}>{t("refresh")}</Button></>
  ) : <p role="status">{t("loadingSettings")}</p>;

  const draft = { enabled, archiveRemoved, include: lines(include), exclude: lines(exclude) };
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);

  async function save() {
    if (!held || !dirty) return;
    setNote("");
    const result = await action.run((ctx) => held.plain.save(draft, ctx));
    if (result.kind === "done") {
      fromPolicy(result.value);
      setNote(t("saved"));
    }
  }

  async function backfill() {
    if (!held || !saved?.enabled || dirty) return;
    setNote("");
    const result = await action.run((ctx) => held.plain.backfill({}, ctx));
    if (result.kind === "done") {
      const { created, failed } = result.value;
      setNote(failed ? `${t("syncResult", created)} ${t("syncFailures", failed)}` : t("syncResult", created));
    }
  }

  return (
    <Stack gap="medium">
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <Stack gap="small">
          <RowList>
            <SwitchRow data={{ "data-worktrees-switch": "" }} label={t("autoSync")} checked={enabled} onChange={setEnabled} disabled={action.pending} />
            <SwitchRow label={t("autoArchive")} description={t("archiveHelp")} checked={archiveRemoved}
              onChange={setArchiveRemoved} disabled={!enabled || action.pending} />
          </RowList>
          <Field.Root>
            <Field.Label>{t("include")}</Field.Label>
            <TextArea className={styles.directoryInput} data-worktrees-include="" value={include} onValueChange={setInclude} rows={3} readOnly={action.pending} spellCheck={false} />
            <Field.Description>{t("includeHelp")}</Field.Description>
          </Field.Root>
          <Field.Root>
            <Field.Label>{t("exclude")}</Field.Label>
            <TextArea className={styles.directoryInput} data-worktrees-exclude="" value={exclude} onValueChange={setExclude} rows={3} readOnly={action.pending} spellCheck={false} />
            <Field.Description>{t("excludeHelp")}</Field.Description>
          </Field.Root>
          <div><Button data-worktrees-save="" type="submit" hierarchy="primary" disabled={!dirty || action.pending}>{t("save")}</Button></div>
        </Stack>
      </form>
      <section className={styles.backfill}>
        <p>{t("backfillHelp")}</p>
        <Button data-worktrees-backfill="" hierarchy="secondary" disabled={!saved.enabled || dirty || action.pending} onClick={() => void backfill()}>
          {t("backfill")}
        </Button>
      </section>
      <ErrorLine text={action.error} />
      {note && <p role="status">{note}</p>}
    </Stack>
  );
}
