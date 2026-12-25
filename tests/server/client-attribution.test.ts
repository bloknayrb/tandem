import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildNotificationText } from "../../src/client/notifications/chat-attention.js";
import { buildCommentNotificationText } from "../../src/client/notifications/comment-attention.js";
import { exportChatMarkdown } from "../../src/client/panels/chat-export.js";
import { agentBylineLabel } from "../../src/client/utils/agentLabel.js";
import { mergePatch } from "../../src/server/annotations/arbiter-merge.js";
import {
  AnnotationRecordSchemaV1,
  AnnotationReplyRecordSchemaV1,
} from "../../src/server/annotations/schema.js";
import { isFinalClaudeThreadReply } from "../../src/server/annotations/thread-handled.js";
import { settledChatIds } from "../../src/server/mcp/chat-handled.js";
import { isLocalModelRecord } from "../../src/server/models/local-period.js";
import {
  classifyClientName,
  clientAttributionLabel,
  isLocalModelIdentity,
} from "../../src/shared/client-attribution.js";
import { Y_MAP_CHAT } from "../../src/shared/constants.js";
import { withMcp } from "../../src/shared/origins.js";
import { sanitizeAnnotation } from "../../src/shared/sanitize.js";
import type { ChatMessage, FlatOffset } from "../../src/shared/types.js";

describe("MCP/ACP client attribution (#2115, #2455, ADR-060 D1)", () => {
  it("classifies known Claude, OpenCode, and other MCP client names", () => {
    expect(classifyClientName(undefined)).toBeUndefined();
    expect(classifyClientName("")).toBeUndefined();
    expect(classifyClientName("claude-code")).toBeUndefined();
    expect(classifyClientName("claude-ai")).toBeUndefined();
    expect(classifyClientName("Claude-Desktop")).toBeUndefined();
    expect(classifyClientName("opencode")).toBe("opencode");
    expect(classifyClientName("OpenCode")).toBe("opencode");
    expect(classifyClientName("opencode-cli")).toBe("opencode");
    expect(classifyClientName("codex-mcp-client")).toBe("codex");
    expect(classifyClientName("codex-cli")).toBe("other");
    expect(classifyClientName("cursor")).toBe("other");
  });

  it("maps clientAttribution to display labels", () => {
    expect(clientAttributionLabel(undefined)).toBeUndefined();
    expect(clientAttributionLabel("claude")).toBeUndefined();
    expect(clientAttributionLabel("opencode")).toBe("OpenCode");
    expect(clientAttributionLabel("codex")).toBe("Codex");
    expect(clientAttributionLabel("other")).toBe("Assistant");
  });

  it("allowlists valid clientAttribution in sanitizeAnnotation and drops invalid values", () => {
    const base = {
      id: "ann_1",
      author: "claude" as const,
      type: "comment",
      audience: "outbound" as const,
      range: { from: 0 as FlatOffset, to: 5 as FlatOffset },
      content: "note",
      status: "pending" as const,
      timestamp: 1000,
    };
    expect(
      sanitizeAnnotation({ ...base, clientAttribution: "opencode" }, () => {}).clientAttribution,
    ).toBe("opencode");
    expect(
      sanitizeAnnotation({ ...base, clientAttribution: "spoofed" as never }, () => {})
        .clientAttribution,
    ).toBeUndefined();
  });

  it("degrades unknown future clientAttribution values to undefined in durable schemas", () => {
    const annParsed = AnnotationRecordSchemaV1.safeParse({
      id: "ann_1",
      author: "claude",
      type: "comment",
      audience: "outbound",
      range: { from: 0, to: 5 },
      content: "hello",
      status: "pending",
      timestamp: 1000,
      rev: 1,
      clientAttribution: "future-agent-v9",
    });
    expect(annParsed.success).toBe(true);
    if (annParsed.success) expect(annParsed.data.clientAttribution).toBeUndefined();

    const replyParsed = AnnotationReplyRecordSchemaV1.safeParse({
      id: "rep_1",
      annotationId: "ann_1",
      author: "claude",
      text: "reply",
      timestamp: 1000,
      rev: 1,
      clientAttribution: "future-agent-v9",
    });
    expect(replyParsed.success).toBe(true);
    if (replyParsed.success) expect(replyParsed.data.clientAttribution).toBeUndefined();
  });

  it("preserves clientAttribution in arbiter-merge IDENTITY group", () => {
    const base = { author: "claude", type: "comment", audience: "outbound", content: "v1" };
    const winner = { ...base, clientAttribution: "opencode" };
    const staleTab = { ...base, content: "v2" };
    const patch = mergePatch(base, winner, staleTab, { loserIsBrowser: true });
    expect(patch.has("clientAttribution")).toBe(false);
  });

  it("keeps clientAttribution decoupled from local-model predicates and inbox settlement", () => {
    const opencodeChat: ChatMessage = {
      id: "m_reply",
      author: "claude",
      text: "Done",
      timestamp: 2000,
      read: true,
      replyTo: "m_user",
      clientAttribution: "opencode",
    };
    expect(isLocalModelIdentity(undefined)).toBe(false);
    expect(isLocalModelIdentity({ provider: "local-ollama", displayName: "Llama" })).toBe(true);
    expect(isLocalModelIdentity({ provider: "openai", displayName: "GPT" })).toBe(false);
    expect(isLocalModelRecord(opencodeChat)).toBe(false);

    const doc = new Y.Doc();
    const chatMap = doc.getMap(Y_MAP_CHAT);
    withMcp(doc, () => chatMap.set("m_reply", opencodeChat));
    expect(settledChatIds(chatMap).has("m_user")).toBe(true);

    expect(
      isFinalClaudeThreadReply({
        author: "claude",
        clientAttribution: "opencode",
        answers: ["c:0"],
      }),
    ).toBe(true);
  });

  it("renders OpenCode and Assistant labels in bylines, exports, and desktop notifications", () => {
    expect(agentBylineLabel(undefined, "Claude", "opencode")).toBe("OpenCode");
    expect(agentBylineLabel(undefined, "Claude", "other")).toBe("Assistant");
    expect(agentBylineLabel(undefined, "Claude", undefined)).toBe("Claude");
    expect(
      agentBylineLabel({ provider: "local-ollama", displayName: "" }, "Claude", "opencode"),
    ).toBe("Local model");

    const md = exportChatMarkdown(
      [
        {
          id: "1",
          author: "claude",
          text: "Hi from OpenCode",
          timestamp: 1_700_000_000_000,
          read: true,
          clientAttribution: "opencode",
        },
      ],
      [],
    );
    expect(md).toContain("**OpenCode**");

    const chatNote = buildNotificationText(
      [
        {
          id: "1",
          author: "claude",
          text: "Hello",
          timestamp: 1000,
          read: true,
          clientAttribution: "opencode",
        },
      ],
      "generic",
      () => null,
    );
    expect(chatNote.title).toBe("OpenCode replied");

    const commentNote = buildCommentNotificationText(
      [
        {
          id: "r1",
          author: "claude",
          text: "Looks good",
          timestamp: 1000,
          read: false,
          clientAttribution: "opencode",
        },
      ],
      "generic",
      () => null,
    );
    expect(commentNote.title).toBe("OpenCode replied to your comment");
  });
});
