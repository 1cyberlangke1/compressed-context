import type { Plugin } from "@opencode/plugin"

type SessionSyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]

/** 统一 synthetic 注入参数：所有面向模型的提示词注入都必须通过此入口，确保用户直接看到原始提示词。 */
export interface SyntheticPromptInput {
  readonly sessionID: string
  readonly text: string
  readonly id?: string
  readonly delivery?: "steer" | "queue"
  readonly resume?: boolean
  readonly metadata?: SessionSyntheticInput["metadata"]
}

/**
 * 输入：Plugin.Context + synthetic 注入参数。
 * 输出：Promise<void>。
 * 预期：强制把发给模型的原始提示词（去末尾换行）作为 `description` 展示给用户，
 *       杜绝把真实提示词藏在模糊标签后面的黑盒注入。
 */
export async function sendSyntheticPrompt(ctx: Plugin.Context, input: SyntheticPromptInput): Promise<void> {
  await ctx.session.synthetic({
    sessionID: input.sessionID,
    ...(input.id === undefined ? {} : { id: input.id }),
    text: input.text,
    description: input.text.trimEnd(),
    delivery: input.delivery ?? "steer",
    resume: input.resume ?? false,
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  })
}
