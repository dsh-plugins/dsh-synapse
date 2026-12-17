import * as React from "react";
import type { ConfigPanelProps } from "@dsh-plugin/dsh-config-api/client";
import type { ConfigValues, ConfigView } from "@dsh-plugin/dsh-config-api";
import type { SynapseConfig } from "../types.js";
import type { Edit } from "./settings-context.js";

const config = (view: ConfigView) => view.value as unknown as SynapseConfig;
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isSecretRef = (value: unknown): value is { $secret: string; set?: boolean } =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  typeof (value as { $secret?: unknown }).$secret === "string";
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !("$secret" in value);

function collectSecretMap(base: unknown, remote: unknown, map: Map<string, unknown>): void {
  if (isSecretRef(base) && isSecretRef(remote)) {
    map.set(base.$secret, remote);
    return;
  }
  if (Array.isArray(base) && Array.isArray(remote)) {
    for (let i = 0; i < Math.min(base.length, remote.length); i++) {
      collectSecretMap(base[i], remote[i], map);
    }
    return;
  }
  if (record(base) && record(remote)) {
    for (const key of Object.keys(base)) {
      if (Object.hasOwn(remote, key)) collectSecretMap(base[key], remote[key], map);
    }
  }
}

function replaceSecretRefs(node: unknown, map: ReadonlyMap<string, unknown>): unknown {
  if (isSecretRef(node)) {
    const replacement = map.get(node.$secret);
    return replacement === undefined ? node : structuredClone(replacement);
  }
  if (Array.isArray(node)) return node.map(item => replaceSecretRefs(item, map));
  if (record(node)) {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      result[key] = replaceSecretRefs(value, map);
    }
    return result;
  }
  return node;
}

/** Swap untouched server-issued secret handles from `base` -> `remote` while keeping local edits. */
export function refreshSecretHandles<T>(base: unknown, draft: T, remote: unknown): T {
  const map = new Map<string, unknown>();
  collectSecretMap(base, remote, map);
  return map.size ? (replaceSecretRefs(draft, map) as T) : draft;
}

/** Carry local edits over unrelated host writes. Lists and secret handles are atomic. */
function merge(base: unknown, draft: unknown, remote: unknown): unknown {
  if (same(base, draft)) return remote;
  if (same(base, remote) || same(draft, remote)) return draft;
  if (record(base) && record(draft) && record(remote)) {
    const result = { ...remote };
    for (const key of new Set([...Object.keys(base), ...Object.keys(draft)])) {
      const value = merge(base[key], draft[key], remote[key]);
      if (value === undefined) delete result[key];
      else result[key] = value;
    }
    return result;
  }
  throw new Error("同一项配置已在其他位置修改。请撤销本页更改，载入最新值后再编辑。");
}

export function useSettingsDraft({ view, client }: ConfigPanelProps) {
  const store = React.useRef({ base: view, draft: config(view), latest: view, conflict: "" });
  const pending = React.useRef<AbortController | undefined>(undefined);
  const [, render] = React.useReducer((n: number) => n + 1, 0);
  const [saving, setSaving] = React.useState(false);
  React.useEffect(() => () => pending.current?.abort(), []);

  const reconcile = React.useCallback(() => {
    const state = store.current;
    if (state.latest.revision < state.base.revision) return;
    if (state.latest.revision === state.base.revision) {
      if (same(config(state.base), config(state.latest))) return;
      state.draft = refreshSecretHandles(config(state.base), state.draft, config(state.latest));
      state.base = state.latest;
      render();
      return;
    }
    try {
      state.draft = merge(config(state.base), state.draft, config(state.latest)) as SynapseConfig;
      state.base = state.latest;
      state.conflict = "";
    } catch (error) {
      state.conflict = (error as Error).message;
    }
    render();
  }, []);
  const receive = React.useCallback((next: ConfigView) => {
    const current = store.current.latest;
    if (
      next.revision > current.revision ||
      (next.revision === current.revision && !same(config(next), config(current)))
    ) {
      store.current.latest = next;
    }
    if (!pending.current) reconcile();
  }, [reconcile]);
  React.useEffect(() => receive(view), [view, receive]);
  const refresh = React.useCallback(async () => receive(await client.read(view.template.id)), [client, view.template.id, receive]);

  function setValue(edit: Edit) {
    store.current.draft = edit(store.current.draft);
    render();
  }
  function discard() {
    const latest = store.current.latest;
    store.current = { base: latest, latest, draft: config(latest), conflict: "" };
    render();
    void refresh().catch(() => {});
  }
  async function persist(edit?: Edit) {
    const state = store.current;
    if (pending.current) throw new Error("正在保存，请稍候。");
    if (state.conflict) throw new Error(state.conflict);
    const controller = new AbortController();
    let submitted = edit ? edit(config(state.base)) : state.draft;
    // Apply row edits to both snapshots before writing so a conflicting draft
    // can reject the action without persisting half of it.
    let draftAtStart = state.draft;
    let nextDraft = edit ? edit(draftAtStart) : submitted;
    pending.current = controller;
    setSaving(true);
    const invokeSave = (payload: SynapseConfig, revision: number) =>
      client.invoke(view.template.id, "settings.save", {
        input: payload as unknown as ConfigValues,
        resource: { id: "settings", revision },
      }, controller.signal);
    try {
      let resource: { revision: string | number } | null | undefined;
      try {
        ({ resource } = await invokeSave(submitted, state.base.revision));
      } catch (cause) {
        const errorMessage = cause instanceof Error
          ? cause.message
          : typeof (cause as { message?: unknown } | null)?.message === "string"
            ? (cause as { message: string }).message
            : String(cause ?? "");
        if (controller.signal.aborted || !/Invalid secret reference/i.test(errorMessage)) {
          throw cause;
        }
        const fresh = await client.read(view.template.id);
        controller.signal.throwIfAborted();
        if (fresh.revision !== state.base.revision) {
          receive(fresh);
          throw new Error("配置已在其他位置修改，请确认后再保存。");
        }
        const refreshedSubmitted = refreshSecretHandles(config(state.base), submitted, config(fresh));
        if (same(submitted, refreshedSubmitted)) {
          throw cause;
        }
        submitted = refreshedSubmitted;
        nextDraft = refreshSecretHandles(config(state.base), nextDraft, config(fresh));
        const nextBaseDraft = refreshSecretHandles(config(state.base), state.draft, config(fresh));
        draftAtStart = state.draft === draftAtStart
          ? nextBaseDraft
          : refreshSecretHandles(config(state.base), draftAtStart, config(fresh));
        state.draft = nextBaseDraft;
        state.base = fresh;
        if (fresh.revision >= state.latest.revision) state.latest = fresh;
        ({ resource } = await invokeSave(submitted, fresh.revision));
      }
      controller.signal.throwIfAborted();
      // Store the acknowledged revision even if the follow-up read disconnects.
      // The read supplies fresh opaque references for any newly set passwords.
      const local = state.draft === draftAtStart ? nextDraft : edit ? edit(state.draft) : state.draft;
      state.base = { ...state.base, revision: Number(resource!.revision), value: submitted as unknown as ConfigValues };
      state.draft = local;
      if (state.latest.revision < state.base.revision) state.latest = state.base;
      const confirmed = await client.read(view.template.id);
      controller.signal.throwIfAborted();
      if (confirmed.revision === state.base.revision) {
        state.draft = merge(submitted, state.draft, config(confirmed)) as SynapseConfig;
        state.base = confirmed;
      }
      if (confirmed.revision >= state.latest.revision) state.latest = confirmed;
    } catch (error) {
      if (!controller.signal.aborted) {
        try { receive(await client.read(view.template.id)); } catch { /* Keep offline edits. */ }
      }
      throw error;
    } finally {
      if (!controller.signal.aborted) {
        pending.current = undefined;
        reconcile();
        setSaving(false);
      }
    }
  }
  const state = store.current;
  return { value: state.draft, view: state.latest, dirty: !same(config(state.base), state.draft),
    conflict: state.conflict, saving, setValue, commit: (edit: Edit) => persist(edit), save: () => persist(), discard, refresh };
}
