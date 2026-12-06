import {
  Button,
  FileButton,
  Table,
  Text,
  TextInput,
  Textarea,
} from "@mantine/core";
import { type FormEvent } from "react";
import { api } from "../api";
import { useConfirm } from "../lib/confirm";
import { notify } from "../lib/notify";
import { useAction } from "../lib/query";
import type { CatalogApp, StoreLinks } from "../types";
import { ResourceDrawer, useDrawerForm } from "./ResourceDrawer";
import { Section } from "./Section";
import { LinkQr } from "./ShareModal";
import { CopyField, Notice } from "./ui";

/*
 * The app's store link (docs/decisions.md *Catalog share links and install
 * bridge* #14): the Google Play and App Store addresses `/s/{appId}` sends a
 * phone to, the card's own title and summary, and the square icon the card
 * shows. A consumer console usually pushes these; the section shows them and
 * lets a member edit them by hand.
 */

type Form = Record<keyof StoreLinks, string>;
const KEYS = ["android", "ios", "title", "summary"] as const;
const EMPTY: StoreLinks = {
  android: null,
  ios: null,
  title: null,
  summary: null,
};

/** Only the keys the user changed; a blank field clears its key. */
export function storeLinksChanges(
  opened: StoreLinks,
  form: Form,
): Partial<StoreLinks> {
  const out: Partial<StoreLinks> = {};
  for (const k of KEYS) {
    const v = form[k].trim() || null;
    if (v !== opened[k]) out[k] = v;
  }
  return out;
}

/**
 * A vertical table's value wraps rather than ellipsing: a long store URL or
 * summary is read in full on a phone too, where a hover title would not show.
 */
const WRAP = { overflowWrap: "anywhere", whiteSpace: "pre-wrap" } as const;

export function StoreLinksSection({
  app,
  canWrite,
  onChange,
}: {
  app: CatalogApp;
  canWrite: boolean;
  /** The app as the server answered after a write. */
  onChange: (app: CatalogApp) => void;
}) {
  const act = useAction();
  const confirm = useConfirm();
  const links = app.storeLinks ?? EMPTY;
  // The drawer compares with what it opened with, never with a later read.
  const edit = useDrawerForm<Form & { opened: StoreLinks }>(() => ({
    android: links.android ?? "",
    ios: links.ios ?? "",
    title: links.title ?? "",
    summary: links.summary ?? "",
    opened: links,
  }));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const changes = storeLinksChanges(edit.form.opened, edit.form);
    if (Object.keys(changes).length === 0) {
      edit.close();
      return;
    }
    const r = await act.run(() =>
      api.updateCatalogApp(app.id, { storeLinks: changes }),
    );
    if (!r) return;
    onChange(r);
    edit.close();
    notify.saved("store link");
  };

  const uploadIcon = async (file: File | null) => {
    if (!file) return;
    const r = await act.run(() =>
      api.uploadCatalogPicture(app.id, "icon", file),
    );
    if (!r) return;
    onChange(r);
    notify.done("Icon uploaded");
  };

  const removeIcon = async () => {
    const c = await confirm({
      title: "Remove the icon?",
      message:
        "The store link card falls back to the preview image, or none. Cards already shared keep showing it until the next upload.",
      confirmLabel: "Remove icon",
      danger: true,
    });
    if (!c.ok) return;
    const ok = await act.run(async () => {
      await api.deleteCatalogPicture(app.id, "icon");
      return true;
    });
    if (!ok) return;
    onChange({ ...app, icon: null });
    notify.deleted("icon");
  };

  const row = (label: string, value: string | null) => (
    <Table.Tr>
      <Table.Th scope="row" w={160}>
        {label}
      </Table.Th>
      <Table.Td>
        <Text component="span" size="sm" style={WRAP}>
          {value ?? "—"}
        </Text>
      </Table.Td>
    </Table.Tr>
  );

  return (
    <Section
      title="Store links"
      description="A public page that shows this app's card and sends a phone to its Google Play or App Store page. It opens once an address is set, whatever the listing."
      actions={
        canWrite ? (
          <>
            <Button
              variant="default"
              onClick={() => {
                act.clear();
                edit.open();
              }}
            >
              Edit store links
            </Button>
            <FileButton onChange={(f) => void uploadIcon(f)} accept="image/png">
              {(props) => (
                <Button variant="default" disabled={act.busy} {...props}>
                  {app.icon ? "Replace icon" : "Upload icon"}
                </Button>
              )}
            </FileButton>
            {app.icon && (
              <Button
                variant="default"
                disabled={act.busy}
                onClick={() => void removeIcon()}
              >
                Remove icon
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {act.error && !edit.opened && <Notice kind="error">{act.error}</Notice>}
      <Table variant="vertical" layout="fixed" withTableBorder={false}>
        <Table.Tbody>
          {row("Google Play", links.android)}
          {row("App Store", links.ios)}
          {row("Title", links.title)}
          {row("Summary", links.summary)}
          <Table.Tr>
            <Table.Th scope="row">Icon</Table.Th>
            <Table.Td>
              {app.icon ? (
                <img
                  src={app.icon.url}
                  alt={`${app.name} icon`}
                  width={48}
                  height={48}
                  style={{ borderRadius: "22%", verticalAlign: "middle" }}
                />
              ) : (
                <Text component="span" size="sm" c="dimmed">
                  None — a square PNG, 192–4096 px, up to 2 MB
                </Text>
              )}
            </Table.Td>
          </Table.Tr>
        </Table.Tbody>
      </Table>
      {app.storeUrl ? (
        <>
          <CopyField label="Store link page" value={app.storeUrl} />
          <LinkQr url={app.storeUrl} />
        </>
      ) : (
        <Text size="sm" c="dimmed">
          No page yet: set a Google Play or App Store address.
        </Text>
      )}
      <ResourceDrawer
        opened={edit.opened}
        onClose={edit.close}
        title="Edit store links"
        submitLabel="Save"
        onSubmit={save}
        busy={act.busy}
        error={edit.opened ? act.error : null}
      >
        <TextInput
          label="Google Play"
          description="https://play.google.com/store/apps/details?id=… — leave blank for none"
          value={edit.form.android}
          onChange={(e) => edit.patch({ android: e.currentTarget.value })}
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
          data-autofocus
        />
        <TextInput
          label="App Store"
          description="https://apps.apple.com/[cc/]app/… — leave blank for none"
          value={edit.form.ios}
          onChange={(e) => edit.patch({ ios: e.currentTarget.value })}
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
        />
        <TextInput
          label="Title"
          description="The card's title; blank uses a public listing's title, then the app's name"
          value={edit.form.title}
          onChange={(e) => edit.patch({ title: e.currentTarget.value })}
          maxLength={100}
          autoComplete="off"
        />
        <Textarea
          label="Summary"
          description="Blank uses a public listing's summary; the app's description is never shown"
          value={edit.form.summary}
          onChange={(e) => edit.patch({ summary: e.currentTarget.value })}
          maxLength={2000}
          autosize
          minRows={3}
        />
      </ResourceDrawer>
    </Section>
  );
}
