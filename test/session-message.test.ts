import { describe, expect, it } from "vitest"

import { sessionMessagesToMessageLikes } from "../src/compression/session-message.ts"

describe("sessionMessagesToMessageLikes", () => {
  it("把 user.text/files 和 assistant.content 转成 MessageLike", () => {
    const messages = sessionMessagesToMessageLikes([
      {
        id: "m1",
        type: "user",
        text: "hello",
        files: [
          {
            data: "aGVsbG8=",
            mime: "image/png",
            name: "x.png",
            source: { type: "inline" },
          },
        ],
      },
      {
        id: "m2",
        type: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "reasoning", text: "hidden" },
          {
            type: "tool",
            name: "read",
            state: { status: "completed", input: { path: "a.txt" }, content: [{ type: "text", text: "ok" }] },
          },
        ],
      },
      { id: "m3", type: "agent-switched", agent: "x" },
    ])
    expect(messages).toHaveLength(2)
    expect(messages[0]?.content[0]).toEqual({ type: "text", text: "hello" })
    expect(messages[0]?.content[1]).toMatchObject({
      type: "media",
      filename: "x.png",
      media: { source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" } },
    })
    expect(messages[1]?.content.some((part) => part.type === "reasoning")).toBe(false)
    expect(messages[1]?.content[0]).toEqual({ type: "text", text: "answer" })
    expect(messages[1]?.content[1]).toMatchObject({ type: "tool-call", name: "read" })
    expect(messages[1]?.content[2]).toMatchObject({ type: "tool-result", name: "read" })
  })

  it("把带正文的 synthetic 续跑消息转成 role=user，使无人值守长任务也能切分可压缩轮次", () => {
    const messages = sessionMessagesToMessageLikes([
      {
        id: "m1",
        type: "synthetic",
        text: "Continue working toward the active goal.",
        metadata: { source: "goal", goalID: "g1" },
      },
      { id: "m2", type: "assistant", content: [{ type: "text", text: "step 1 done" }] },
      { id: "m3", type: "synthetic", text: "   " },
      {
        id: "m4",
        type: "synthetic",
        text: "Continue working toward the active goal.",
        metadata: { source: "goal", goalID: "g1" },
      },
    ])
    expect(messages).toHaveLength(3)
    expect(messages[0]).toEqual({
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "Continue working toward the active goal." }],
    })
    expect(messages[1]?.role).toBe("assistant")
    expect(messages[2]).toEqual({
      id: "m4",
      role: "user",
      content: [{ type: "text", text: "Continue working toward the active goal." }],
    })
  })
})
