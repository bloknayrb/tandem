import { API_SCRATCHPAD } from "../../shared/api-paths";
import { BYO_MODELS_ENABLED } from "../../shared/constants";
import { type CapturedAnchor, type ChatMessage, isChatNoticeRow } from "../../shared/types";
import { agentBylineLabel } from "../utils/agentLabel";
import { MCP_BASE_URL } from "../utils/backend-ports";

export interface ChatExportDocument {
  id: string;
  fileName: string;
}

function isoDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function isoTime(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(11, 19) + "Z";
}

function anchorBlockquote(anchor: CapturedAnchor): string {
  return anchor.textSnapshot
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

/** Deterministic, path-free Markdown representation of the complete conversation. */
export function exportChatMarkdown(
  messages: readonly ChatMessage[],
  openDocs: readonly ChatExportDocument[],
  claudeLabel = "Claude",
): string {
  const fileNames = new Map(
    openDocs.flatMap((doc) => {
      const fileName = doc.fileName.split(/[\\/]/).pop()?.trim();
      return fileName ? [[doc.id, fileName] as const] : [];
    }),
  );
  const sorted = [...messages].sort(
    (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id),
  );
  const lines = ["# Tandem chat export", ""];
  let currentDate = "";

  for (const message of sorted) {
    const date = isoDate(message.timestamp);
    if (date !== currentDate) {
      currentDate = date;
      lines.push(`## ${date}`, "");
    }
    // A notice row is Tandem's, not Claude's words (#1123 part B, Ruling B-c).
    const author =
      BYO_MODELS_ENABLED && isChatNoticeRow(message)
        ? "Tandem"
        : message.author === "claude"
          ? agentBylineLabel(message.agentIdentity, claudeLabel, message.clientAttribution)
          : "You";
    const metadata = [`**${author}**`, isoTime(message.timestamp)];
    const fileName = message.documentId ? fileNames.get(message.documentId) : undefined;
    if (fileName) metadata.push(`\`${fileName.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``);
    lines.push(metadata.join(" · "), "");
    if (message.anchor) {
      lines.push(anchorBlockquote(message.anchor), "");
    }
    // Message Markdown is intentionally verbatim. Surrounding blank lines and
    // separators provide structure without re-indenting or escaping the body.
    lines.push(message.text, "", "---", "");
  }

  return lines.join("\n").replace(/(?:---\n\n){2}$/u, "---\n");
}

/** Open the exported conversation as a new scratchpad. Throws with the server's reason. */
export async function exportChatToScratchpad(
  messages: readonly ChatMessage[],
  fileNames: ReadonlyMap<string, string>,
): Promise<void> {
  const content = exportChatMarkdown(
    messages,
    Array.from(fileNames, ([id, fileName]) => ({ id, fileName })),
  );
  const response = await fetch(`${MCP_BASE_URL}${API_SCRATCHPAD}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  const result = (await response.json().catch(() => null)) as { message?: string } | null;
  if (!response.ok) throw new Error(result?.message ?? "Chat could not be exported.");
}

export function localChatDateLabel(timestamp: number, now = new Date()): string {
  const date = new Date(timestamp);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDelta = Math.round((startToday - startDate) / 86_400_000);
  if (dayDelta === 0) return "Today";
  if (dayDelta === 1) return "Yesterday";
  return date.toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" });
}
