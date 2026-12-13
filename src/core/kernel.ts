/**
 * 声明式功能内核：注册表 + 内部事件总线。
 *
 * 输入：各功能用 `defineFeature` 声明的特征（关心的事件类型、可控的工具名、
 *       控制工具可见性的布尔设置键、设置变化回调）。
 * 输出：`createKernel` 派生的已处理事件类型集合、工具可见性表与统一的
 *       `notifySettings` 分发。
 * 预期：新增功能只声明一次——事件订阅过滤、工具广告策略与设置变化响应都从
 *       特征派生，不再在入口文件里手写三处同步的 if 列表；模块零依赖，
 *       不 import 插件上下文，宿主形状留在上层。
 */

/** 内部事件：类型字符串 + 未校验载荷（载荷形状由订阅方自行收窄）。 */
export interface KernelEvent {
  readonly type: string
  readonly data: unknown
}

/** 内部事件处理器：可同步可异步，异常由总线隔离（一个处理器失败不影响其余）。 */
export type KernelEventHandler = (event: KernelEvent) => void | Promise<void>

/**
 * 一条功能特征声明（`defineFeature` 的入参）。
 * 输入：声明方填写的字段。
 * 输出：冻结的 `Feature`。
 * 预期：`tool` 与 `settingKey` 成对出现时，该工具的可见性由设置键决定；
 *       `onSettingsChange` 在每次设置保存/外部变更后按注册顺序被统一回调。
 */
export interface FeatureDefinition<S = Readonly<Record<string, unknown>>> {
  readonly name: string
  readonly events?: readonly string[]
  readonly tool?: string
  readonly settingKey?: string
  readonly onSettingsChange?: (settings: S) => void | Promise<void>
  readonly onEvent?: KernelEventHandler
}

/** 一条已声明的功能特征：声明原样冻结（`events` 另存冻结副本）。 */
export interface Feature<S = Readonly<Record<string, unknown>>> extends FeatureDefinition<S> {
  readonly name: string
}

/**
 * 输入：特征声明（含非空 `name`）。
 * 输出：冻结的特征。
 * 预期：声明期就拦住空名，避免注册了却无法追踪来源；`events` 复制为冻结数组，
 *       调用方事后改原数组不会影响已派生的事件集合。
 */
export function defineFeature<S = Readonly<Record<string, unknown>>>(
  definition: FeatureDefinition<S>,
): Feature<S> {
  if (definition.name.trim().length === 0) {
    throw new Error("feature name must not be empty")
  }
  return Object.freeze({
    ...definition,
    ...(definition.events === undefined ? {} : { events: Object.freeze([...definition.events]) }),
  })
}

/**
 * 内部事件总线：类型化订阅与串行分发。
 * 输入：`subscribe(类型, 处理器)` / `emit(类型, 载荷)`。
 * 输出：取消订阅函数；`emit` 依次跑完该类型全部处理器后返回。
 * 预期：处理器异常被隔离并继续后续处理器（单个功能坏掉不拖垮整条总线），
 *       取消订阅后不再投递；本总线只服务插件内部，不替代宿主事件流。
 */
export class KernelEventBus {
  readonly #handlers = new Map<string, Set<KernelEventHandler>>()

  /**
   * 输入：事件类型 + 处理器。
   * 输出：取消订阅函数（幂等）。
   * 预期：同类型多处理器按订阅顺序执行。
   */
  subscribe(type: string, handler: KernelEventHandler): () => void {
    let bucket = this.#handlers.get(type)
    if (bucket === undefined) {
      bucket = new Set()
      this.#handlers.set(type, bucket)
    }
    bucket.add(handler)
    return () => {
      bucket.delete(handler)
      if (bucket.size === 0) this.#handlers.delete(type)
    }
  }

  /**
   * 输入：事件类型 + 载荷。
   * 输出：无（Promise 在全部处理器跑完后 resolve）。
   * 预期：快照当前处理器集合后串行执行；单个处理器抛错只影响自己。
   */
  async emit(type: string, data: unknown): Promise<void> {
    const bucket = this.#handlers.get(type)
    if (bucket === undefined) return
    const event: KernelEvent = { type, data }
    for (const handler of [...bucket]) {
      try {
        await handler(event)
      } catch {
        // 单个功能处理器失败不拖垮整条总线；错误留在功能内部处理。
      }
    }
  }
}

/**
 * 输入：特征列表。
 * 输出：去重后的事件类型数组（按首次出现顺序）。
 * 预期：订阅宿主事件流时以此过滤投递；新特征声明的事件自动进集合。
 */
export function deriveHandledEventTypes<S = Readonly<Record<string, unknown>>>(
  features: readonly Feature<S>[],
): readonly string[] {
  const seen = new Set<string>()
  const types: string[] = []
  for (const feature of features) {
    for (const type of feature.events ?? []) {
      if (!seen.has(type)) {
        seen.add(type)
        types.push(type)
      }
    }
  }
  return types
}

/**
 * 输入：特征列表。
 * 输出：`工具名 → 控制该工具的特征` 表（无工具的特征不进表）。
 * 预期：重复工具名以先声明者为准并在构造特征时可被契约测试发现。
 */
export function deriveToolFeatures<S = Readonly<Record<string, unknown>>>(
  features: readonly Feature<S>[],
): ReadonlyMap<string, Feature<S>> {
  const tools = new Map<string, Feature<S>>()
  for (const feature of features) {
    if (feature.tool !== undefined && !tools.has(feature.tool)) {
      tools.set(feature.tool, feature)
    }
  }
  return tools
}

/**
 * 输入：特征列表 + 设置记录 + 是否子代理会话。
 * 输出：`工具名 → 是否可见` 表。
 * 预期：子代理一律隐藏全部受控工具；否则看特征的 `settingKey` 布尔值，
 *       未声明设置键的工具恒可见；设置里没有该键时按不可见处理（安全侧）。
 */
export function deriveToolVisibility<S extends Readonly<Record<string, unknown>>>(
  features: readonly Feature<S>[],
  settings: S,
  roleHidden: boolean,
): Readonly<Record<string, boolean>> {
  const visibility: Record<string, boolean> = {}
  for (const [tool, feature] of deriveToolFeatures(features)) {
    if (roleHidden) {
      visibility[tool] = false
    } else if (feature.settingKey === undefined) {
      visibility[tool] = true
    } else {
      visibility[tool] = settings[feature.settingKey] === true
    }
  }
  return visibility
}

/**
 * 输入：特征列表 + 设置记录 + 是否子代理会话。
 * 输出：需要从工具表中删除的工具名列表。
 * 预期：等价于可见性表的 false 项，供广告策略直接消费。
 */
export function deriveHiddenTools<S extends Readonly<Record<string, unknown>>>(
  features: readonly Feature<S>[],
  settings: S,
  roleHidden: boolean,
): readonly string[] {
  const visibility = deriveToolVisibility(features, settings, roleHidden)
  return Object.entries(visibility)
    .filter(([, visible]) => !visible)
    .map(([tool]) => tool)
}

/** 内核实例：特征表 + 总线 + 三个派生入口（事件集合 / 工具可见性 / 设置变化）。 */
export interface Kernel<S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly features: readonly Feature<S>[]
  readonly bus: KernelEventBus
  /** 派生结果：全部特征声明的事件类型（去重、保序）。 */
  readonly handledEventTypes: readonly string[]
  /** 输入：设置记录 + 是否子代理；输出：工具可见性表。 */
  toolVisibility(settings: S, roleHidden: boolean): Readonly<Record<string, boolean>>
  /** 输入：设置记录 + 是否子代理；输出：要隐藏的工具名。 */
  hiddenTools(settings: S, roleHidden: boolean): readonly string[]
  /**
   * 输入：刚保存/变更后的设置记录。
   * 输出：无（Promise 在全部回调跑完后 resolve）。
   * 预期：按注册顺序依次调用每个特征的 `onSettingsChange`，某个抛错向上抛、
   *       中断后续——设置响应的失败必须让调用方知道，不静默吞掉。
   */
  notifySettings(settings: S): Promise<void>
}

/**
 * 输入：特征列表。
 * 输出：内核实例（特征的 `onEvent` 自动订阅到总线）。
 * 预期：特征声明一次，事件集合、工具可见性与设置回调三者自动一致。
 */
export function createKernel<S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
  features: readonly Feature<S>[],
): Kernel<S> {
  const bus = new KernelEventBus()
  for (const feature of features) {
    if (feature.onEvent === undefined) continue
    for (const type of feature.events ?? []) {
      bus.subscribe(type, feature.onEvent)
    }
  }
  const frozen = Object.freeze([...features])
  return {
    features: frozen,
    bus,
    handledEventTypes: deriveHandledEventTypes(frozen),
    toolVisibility: (settings, roleHidden) => deriveToolVisibility(frozen, settings, roleHidden),
    hiddenTools: (settings, roleHidden) => deriveHiddenTools(frozen, settings, roleHidden),
    notifySettings: async (settings) => {
      for (const feature of frozen) {
        if (feature.onSettingsChange !== undefined) {
          await feature.onSettingsChange(settings)
        }
      }
    },
  }
}

/**
 * 输入：全局 Symbol + 工厂函数。
 * 输出：进程级单例值（首次创建，后续复用）。
 * 预期：多 location 实例与热重载可能各加载一份模块副本，挂 `globalThis` 的
 *       Symbol 只创建一次，保证跨实例共享状态恰好一份；本函数是这类单例的唯一入口，
 *       不再各模块手写 holder 样板。
 */
export function processRegistry<T>(key: symbol, create: () => T): T {
  const holder = globalThis as unknown as Record<symbol, T | undefined>
  const existing = holder[key]
  if (existing !== undefined) return existing
  const created = create()
  holder[key] = created
  return created
}
