import type {
  AcpPermissionBlock,
  AcpPermissionRequestView,
  AcpPermissionTarget,
} from "../../shared/acp/contract";
import type { TANDEM_CLASSIFIER_GATED_TOOLS } from "../../shared/launcher/claude-flags";

/** What a permission card says in Tandem's own words (ADR-060 D6). */

type GatedTool = (typeof TANDEM_CLASSIFIER_GATED_TOOLS)[number];

/** Read as "<agent> wants to …", before the name of the target. */
const ACTION: Record<GatedTool, string> = {
  tandem_open: "open",
  tandem_edit: "change text in",
  tandem_appendContent: "add text to",
  tandem_editList: "change a list in",
  tandem_save: "save",
  tandem_rename: "rename",
  tandem_close: "close",
  tandem_exportAnnotations: "export the comments of",
  tandem_restoreBackup: "restore an earlier version of",
  tandem_removeAnnotation: "remove",
};

const BLOCKED: Record<AcpPermissionBlock, (agent: string) => string> = {
  "waiting-for-details": (agent) => `${agent} has not said yet what exactly it wants to do.`,
  "too-long": () =>
    "There is more text here than can be checked on a card, so you can only deny it.",
  "unknown-target": () =>
    "What this would act on is not open in Tandem or was not named, so you can only deny it.",
  "unknown-argument": (agent) =>
    `${agent} sent something that this action does not have, so you can only deny it.`,
  "details-disagree": (agent) =>
    `${agent} described this request in two different ways, so you can only deny it.`,
};

/** The action, or the tool's own name when a newer server asks about one this
 *  client does not know. */
export function permissionAction(tool: string): string {
  return Object.hasOwn(ACTION, tool) ? ACTION[tool as GatedTool] : `use ${tool} on`;
}

export function permissionSummary(card: Pick<AcpPermissionRequestView, "tool" | "target">): string {
  return `${permissionAction(card.tool)} ${card.target?.name ?? "something"}`;
}

export function blockedText(block: AcpPermissionBlock, agent: string): string {
  return Object.hasOwn(BLOCKED, block) ? BLOCKED[block](agent) : "You can only deny this request.";
}

/** What a Deny does and doesn't do to the file. Changes the user allowed are in
 *  the document already, so a Deny alone doesn't keep them out of it. */
export function savingText(saving: AcpPermissionTarget["saving"], agent: string): string | null {
  if (saving === "by-itself") {
    return `Tandem normally saves this file by itself about once a minute, including changes you allowed. Deny only stops ${agent} from saving it now.`;
  }
  if (saving === "when-asked") {
    return "Tandem doesn't save this kind of file by itself. If you deny, the file stays as it is until it is saved.";
  }
  return null;
}
