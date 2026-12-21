import type { Schema } from "effect"

import { isSessionDeleted } from "./deleted-sessions.ts"
import { sessionChains, withSessionLock } from "./session-lock.ts"
import { forgetStateCache, loadState, parseState, rememberStateCache, stateKey, type State, type StorageLike } from "./state.ts"

/** 一次状态事务的结果；next 缺省表示只读，不写回。 */
export interface StateMutation<T> {
  readonly next?: State
  readonly result: T
}

/** 同一 storage 上的会话级状态存储。 */
export interface StateStore {
  /** 输入：sessionID；输出：当前状态快照。 */
  read(sessionID: string): Promise<State>
  /**
   * 输入：sessionID + 变更函数。
   * 输出：变更函数返回的 result。
   * 预期：同一 sessionID 的事务串行执行；事务内重新读取状态，不信任外部快照。
   */
  transact<T>(
    sessionID: string,
    mutate: (state: State) => StateMutation<T> | Promise<StateMutation<T>>,
  ): Promise<T>
}

/** 每个 storage 实例一份 store；测试替身之间互不干扰。 */
const stores = new WeakMap<StorageLike, StateStore>()

/**
 * 输入：storage。
 * 输出：该 storage 对应的 StateStore。
 * 预期：首次调用创建，之后复用；锁不会跨 storage 共享。
 */
export function stateStore(storage: StorageLike): StateStore {
  const existing = stores.get(storage)
  if (existing !== undefined) return existing
  const created = createStateStore(storage)
  stores.set(storage, created)
  return created
}

/**
 * 输入：storage。
 * 输出：新的 StateStore。
 * 预期：测试可直接创建独立实例；生产代码用 stateStore() 复用。
 */
export function createStateStore(storage: StorageLike): StateStore {
  /**
   * 每个会话一条 Promise 链；链尾只表示前一个事务已结束，不传递结果。
   * 链表挂在进程级 globalThis 上：插件按 location 各加载一份，每份的 storage 包装对象可能
   * 不同，但写入的是同一份全局 storage key，所以锁必须跨实例共享，否则并发读改写会互相覆盖。
   */
  const tails = sessionChains(CHAINS_KEY)

  const read = async (sessionID: string): Promise<State> => loadState(storage, sessionID)

  const transact = async <T>(
    sessionID: string,
    mutate: (state: State) => StateMutation<T> | Promise<StateMutation<T>>,
  ): Promise<T> =>
    withSessionLock(tails, sessionID, async () => {
      const state = parseState(await storage.get(stateKey(sessionID)))
      const mutation = await mutate(state)
      if (mutation.next !== undefined && mutation.next !== state && !isSessionDeleted(sessionID)) {
        await storage.set(stateKey(sessionID), mutation.next as unknown as Schema.Json)
        rememberStateCache(storage, sessionID, mutation.next)
      }
      return mutation.result
    })

  return { read, transact }
}

/** 串行删除会话状态：与在途 transact 互斥，避免删除后被延迟落盘复活。 */
export async function removeStateLocked(storage: StorageLike, sessionID: string): Promise<void> {
  const tails = sessionChains(CHAINS_KEY)
  await withSessionLock(tails, sessionID, async () => {
    forgetStateCache(storage, sessionID)
    await storage.remove(stateKey(sessionID))
  })
}

/** 进程级会话锁表；同一个进程里的所有 StateStore 共用。 */
const CHAINS_KEY = Symbol.for("compressed-context.state-chains")
