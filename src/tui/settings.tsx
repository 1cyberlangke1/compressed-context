import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"

import { resolveMessages } from "../i18n/index.ts"
import { contextRpc, rpcLocation } from "../shared/rpc.ts"
import { localeArgument, type ModelIdentity, type Settings } from "../shared/settings.ts"
import type { UpdateCheckResult } from "../shared/update.ts"
import { PLUGIN_VERSION } from "../shared/version.ts"
import {
  buildPickerOptions,
  currentKeyOf,
  isExactKey,
  modelKey,
  providerCount,
  toEntries,
  windowOf,
  type ModelEntry,
} from "./settings/models.ts"
import { buildSettingsTabs, GLOBAL_SCOPE } from "./settings/tabs.ts"
import { showUnifiedSelect } from "./settings/sub-dialogs.tsx"
import type { HeaderUpdateBadge, ScopeChip } from "./settings/kit-types.ts"
import { SettingsPanel } from "./settings/ui-kit.tsx"
import { createUpdateMenu, DEFAULT_UPDATE_DEPS, type UpdateDeps } from "./update-menu.tsx"
import type { UpdateSettings } from "./types.ts"

/** 输入：配置键；输出：展示名。预期：精确键显示成 [提供商]模型。 */
function formatScopeLabel(key: string): string {
  if (!isExactKey(key)) return key
  const slash = key.indexOf("/")
  return `[${key.slice(0, slash)}]${key.slice(slash + 1)}`
}

/**
 * 输入：TUI 插件上下文 + 设置；`updateDeps` 仅供测试注入。
 * 输出：注册 `/compressed-context` 命令（斜杠 + 命令面板）。
 * 预期：打开单窗双栏设置中心（含顶部作用域栏、三大功能域分页与内联编辑/选择），
 *       不套娃、不闪屏、光标不跳回首行；切换语言后命令自动刷新。
 */
export function SettingsCommand(props: {
  readonly context: Context
  readonly settings: Settings
  readonly updateSettings: UpdateSettings
  readonly updateDeps?: UpdateDeps
}) {
  const copy = createMemo(() => resolveMessages(localeArgument(props.settings.locale)))
  const [resolvedWindow, setResolvedWindow] = createSignal<number | undefined>(undefined)
  const [updateResult, setUpdateResult] = createSignal<UpdateCheckResult | undefined>(undefined)
  const [activeScope, setActiveScope] = createSignal<string>(GLOBAL_SCOPE)

  const openUpdate = createUpdateMenu(props.context, copy, {
    deps: props.updateDeps ?? DEFAULT_UPDATE_DEPS,
    onResult: setUpdateResult,
    locale: () => localeArgument(props.settings.locale),
  })

  const routeSessionID = (): string | undefined => {
    const route = props.context.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  }

  let disposed = false
  const isDisposed = (): boolean => disposed
  let fetchSeq = 0
  onCleanup(() => {
    disposed = true
  })

  const fetchWindow = async (sessionID: string | undefined): Promise<void> => {
    const seq = ++fetchSeq
    try {
      const got = await contextRpc(props.context.client).settingsGet(
        sessionID === undefined ? {} : { sessionID },
        rpcLocation(props.context, sessionID),
      )
      if (isDisposed() || seq !== fetchSeq) return
      if (typeof got.resolvedWindow === "number" && Number.isFinite(got.resolvedWindow) && got.resolvedWindow > 0) {
        setResolvedWindow(got.resolvedWindow)
      }
    } catch {
      // server plugin not loaded
    }
  }

  onMount(() => {
    void fetchWindow(routeSessionID())
  })

  const activeLocation = () => {
    const sessionID = routeSessionID()
    try {
      const sessionLoc =
        sessionID === undefined ? undefined : props.context.data.session.get(sessionID)?.location
      if (sessionLoc !== undefined) return sessionLoc
    } catch {
      // ignore missing session store in minimal hosts
    }
    try {
      return props.context.data.location.default()
    } catch {
      return undefined
    }
  }

  const modelEntries = (): readonly ModelEntry[] => {
    try {
      const store = props.context.data.location.model
      const loc = activeLocation()
      const scoped = loc !== undefined ? store.list(loc) : undefined
      const raw = scoped !== undefined && scoped.length > 0 ? scoped : (store.list() ?? [])
      const normalized: ModelEntry[] = []
      for (const item of raw) {
        const model = item as unknown as {
          readonly providerID?: unknown
          readonly modelID?: unknown
          readonly id?: unknown
          readonly name?: unknown
          readonly limit?: { readonly context?: unknown }
        } | undefined
        if (model === undefined) continue
        const providerID = typeof model.providerID === "string" ? model.providerID : ""
        const id =
          typeof model.modelID === "string" && model.modelID.length > 0
            ? model.modelID
            : typeof model.id === "string"
              ? model.id
              : ""
        if (providerID.length === 0 || id.length === 0) continue
        const rawLimit = model.limit?.context
        normalized.push({
          providerID,
          id,
          name: typeof model.name === "string" && model.name.length > 0 ? model.name : id,
          limit: typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 0,
        })
      }
      return toEntries(normalized)
    } catch {
      return []
    }
  }

  const currentModel = (): ModelIdentity | undefined => {
    const picked = props.context.ui.model.current()
    return picked === undefined ? undefined : { providerID: picked.providerID, id: picked.modelID }
  }

  const scopeKeys = createMemo<readonly string[]>(() => {
    const currentKey = currentKeyOf(modelEntries(), currentModel())
    return [...new Set([GLOBAL_SCOPE, ...(currentKey !== undefined ? [currentKey] : []), ...Object.keys(props.settings.models)])]
  })

  const effectiveScope = createMemo<string>(() =>
    scopeKeys().includes(activeScope()) ? activeScope() : GLOBAL_SCOPE,
  )

  /** 输入：无；输出：顶部作用域芯片列表（全局 + 当前模型 + 已配置模型）。 */
  const scopes = createMemo<readonly ScopeChip[]>(() => {
    const currentKey = currentKeyOf(modelEntries(), currentModel())
    const active = effectiveScope()
    return scopeKeys().map((key) => ({
      id: key,
      label:
        key === GLOBAL_SCOPE
          ? copy().settings.scopeGlobal
          : key === currentKey
            ? `${copy().settings.modelCurrent}: ${formatScopeLabel(key)}`
            : formatScopeLabel(key),
      active: key === active,
    }))
  })

  const cycleScope = (delta: -1 | 1): void => {
    const list = scopes()
    if (list.length <= 1) return
    const idx = Math.max(
      0,
      list.findIndex((item) => item.active),
    )
    const next = list[(idx + delta + list.length) % list.length]
    if (next !== undefined) setActiveScope(next.id)
  }

  const pickModelScope = async (): Promise<void> => {
    let entries = modelEntries()
    if (entries.length === 0) {
      const loc = activeLocation()
      try {
        await props.context.data.location.model.sync(loc)
      } catch {
        // ignore sync failure and fall back to cached entries
      }
      if (isDisposed()) return
      entries = modelEntries()
    }
    const currentKey = currentKeyOf(entries, currentModel())
    const pickerOptions = buildPickerOptions({
      entries,
      overrides: props.settings.models,
      currentKey,
      copy: copy(),
    })
    const pickedKey = await showUnifiedSelect<string>(props.context, {
      title: copy().settings.modelPicker,
      placeholder: copy().settings.modelPickerHint,
      locale: localeArgument(props.settings.locale),
      options: pickerOptions.map((option) => {
        const detail = [option.description, option.footer]
          .filter((part): part is string => part !== undefined && part.length > 0)
          .join(" · ")
        return {
          title: option.title,
          value: option.value.key,
          ...(detail.length === 0 ? {} : { detail }),
        }
      }),
    })
    if (isDisposed()) return
    if (pickedKey !== undefined) {
      let chosenKey = pickedKey
      if (!isExactKey(chosenKey) && providerCount(entries, chosenKey) > 1) {
        const scope = await showUnifiedSelect<string>(props.context, {
          title: copy().settings.modelScopeTitle,
          locale: localeArgument(props.settings.locale),
          options: [
            {
              title: copy().settings.modelScopeAll(chosenKey, providerCount(entries, chosenKey)),
              value: "name",
            },
            ...entries
              .filter((entry) => entry.id === chosenKey)
              .map((entry) => ({
                title: copy().settings.modelScopeExact(`[${entry.providerID}]${entry.id}`),
                value: modelKey(entry),
              })),
          ],
        })
        if (isDisposed()) return
        if (scope === undefined) {
          openSettings()
          return
        }
        chosenKey = scope === "name" ? chosenKey : scope
      }
      setActiveScope(chosenKey)
    }
    openSettings()
  }

  const triggerUpdate = async (): Promise<void> => {
    const updated = await openUpdate()
    if (!isDisposed() && !updated) openSettings()
  }

  const updateBadge = createMemo<HeaderUpdateBadge>(() => {
    const result = updateResult()
    if (result?.kind === "update-available") {
      return { label: `↑ v${result.latestVersion}`, tone: "warning", onTrigger: triggerUpdate }
    }
    if (result?.kind === "failed") {
      return { label: `v${PLUGIN_VERSION} !`, tone: "error", onTrigger: triggerUpdate }
    }
    return { label: `v${PLUGIN_VERSION}`, tone: "muted", onTrigger: triggerUpdate }
  })

  const tabs = createMemo(() => {
    const scope = effectiveScope()
    const windowTokens =
      scope === GLOBAL_SCOPE ? resolvedWindow() : windowOf(modelEntries(), scope)
    return buildSettingsTabs({
      settings: props.settings,
      copy: copy(),
      scope,
      windowTokens,
      updateSettings: props.updateSettings,
    })
  })

  /** 打开单窗双栏设置中心。 */
  const openSettings = (): void => {
    void fetchWindow(routeSessionID())
    props.context.ui.dialog.show(() => (
      <SettingsPanel
        context={props.context}
        title={() => copy().settings.title}
        tabs={tabs}
        scopes={scopes}
        onSelectScope={(id) => {
          setActiveScope(id)
        }}
        onCycleScope={cycleScope}
        onAddScope={pickModelScope}
        updateBadge={updateBadge}
        locale={() => localeArgument(props.settings.locale)}
        uiCopy={() => ({
          footerHint: copy().settings.footerHint,
          footerHintEditing: copy().settings.footerHintEditing,
          footerHintPicker: copy().settings.footerHintPicker,
          searchPlaceholder: copy().settings.searchPlaceholder,
          invalidInput: copy().settings.invalidInput,
        })}
      />
    ))
    props.context.ui.dialog.set({ size: "large", centered: true })
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "compressed-context.settings",
        title: copy().command.title,
        description: copy().command.description,
        group: copy().command.group,
        slash: { name: "compressed-context" },
        palette: true,
        run() {
          openSettings()
        },
      },
    ],
  }))

  return null
}
