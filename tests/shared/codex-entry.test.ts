import { describe, expect, it } from "vitest";

import {
  type CodexEdit,
  codexEntryState,
  codexHandEdit,
  readCodexConfigText,
  removeCodexEntry,
  setCodexEntry,
} from "../../src/shared/integrations/codex-entry.js";
import {
  CODEX_READ_TOOLS,
  CODEX_REPLY_TOOLS,
  codexApprovalLines,
  codexEntryLines,
  codexInlineEntry,
} from "../../src/shared/integrations/codex-entry-lines.js";
import { TANDEM_PREAPPROVED_TOOLS } from "../../src/shared/launcher/claude-flags.js";

const URL = "http://127.0.0.1:3479/mcp";
const OLD = "http://localhost:4000/mcp";

function open(text: string) {
  const config = readCodexConfigText(Buffer.from(text, "utf8"));
  if (config.state !== "ok") throw new Error("fixture does not parse");
  return config;
}
/** An edit without the parsed copy it carries. */
const textOf = (edit: CodexEdit) =>
  edit.outcome === "changed" ? { outcome: edit.outcome, text: edit.text } : edit;
const set = (text: string) => textOf(setCodexEntry(open(text), URL));
const remove = (text: string) => textOf(removeCodexEntry(open(text)));
const stateOf = (text: string) => codexEntryState(open(text).root);

const USER = `# my notes
model = "gpt-x"   # keep
seen = 9007199254740993

[mcp_servers.other]
command = "x"
env = { KEY = "s3cret" }

[tui]
theme = "a"
`;

describe("codex reply tools", () => {
  it("are all tools Tandem already treats as safe to pre-approve", () => {
    expect(TANDEM_PREAPPROVED_TOOLS).toEqual(
      expect.arrayContaining([...CODEX_REPLY_TOOLS, ...CODEX_READ_TOOLS]),
    );
  });
});

describe("setCodexEntry adds an entry", () => {
  it.each([
    ["an empty file", "", codexEntryLines(URL)],
    ["a file of the user's", USER, `${USER}\n${codexEntryLines(URL)}`],
    ["no final newline", 'model = "x"', `model = "x"\n\n${codexEntryLines(URL)}`],
    [
      "CRLF",
      "a = 1\r\n[t]\r\nb = 2\r\n",
      `a = 1\r\n[t]\r\nb = 2\r\n\r\n${codexEntryLines(URL).replaceAll("\n", "\r\n")}`,
    ],
    ["a byte order mark", "\uFEFFa = 1\n", `\uFEFFa = 1\n\n${codexEntryLines(URL)}`],
    ["an explicit parent table", "[mcp_servers]\n", `[mcp_servers]\n\n${codexEntryLines(URL)}`],
  ])("to %s", (_name, before, after) => {
    expect(set(before)).toEqual({ outcome: "changed", text: after });
  });

  it("lets Codex reply without asking, and nothing more", () => {
    expect(stateOf(codexEntryLines(URL))).toEqual({
      transport: "http",
      url: URL,
      disabled: false,
      asksBefore: [],
      hidden: [],
      editsWithoutAsking: false,
    });
  });

  it("refuses when the parent is an inline table, which can't be extended", () => {
    expect(set('mcp_servers = { other = { command = "x" } }\n')).toEqual({ outcome: "manual" });
  });
});

describe("setCodexEntry on an existing entry", () => {
  it("leaves another spelling of the same address alone", () => {
    for (const url of ["http://localhost:3479/mcp", "http://[::1]:3479/mcp/"]) {
      expect(set(`[mcp_servers]\ntandem = { url = "${url}" }\n`)).toEqual({ outcome: "unchanged" });
    }
  });

  it("changes only the address", () => {
    const before = (url: string) => `${USER}
[mcp_servers.tandem]
enabled = false # off on purpose
url = "${url}" # mine
startup_timeout_sec = 9

[mcp_servers.tandem.tools.tandem_edit]
approval_mode = "prompt"
`;
    expect(set(before(OLD))).toEqual({ outcome: "changed", text: before(URL) });
    expect(set(before(URL))).toEqual({ outcome: "unchanged" });
  });

  it.each([
    ["quoted keys", `["mcp_servers".'tandem']\n'url' = '${OLD}'\n`],
    [
      "sub-tables first",
      `[mcp_servers.tandem.tools.tandem_edit]\nenabled = false\n[mcp_servers.tandem]\nurl = "${OLD}"\n`,
    ],
  ])("finds it with %s", (_name, text) => {
    const edit = set(text);
    expect(edit.outcome).toBe("changed");
    expect(edit.outcome === "changed" && stateOf(edit.text)?.url).toBe(URL);
  });

  it.each([
    ["an address that isn't Tandem's", '[mcp_servers.tandem]\nurl = "https://example.com/mcp"\n'],
    ["a lookalike host", '[mcp_servers.tandem]\nurl = "http://127.0.0.1.example.com/mcp"\n'],
    ["a command", '[mcp_servers.tandem]\ncommand = "npx"\n'],
    ["neither", "[mcp_servers.tandem]\nenabled = false\n"],
    ["an inline table", `[mcp_servers]\ntandem = { url = "${OLD}" }\n`],
    ["dotted keys", `mcp_servers.tandem.url = "${OLD}"\n`],
    [
      "a header inside a string",
      `[a]\nb = """\n[mcp_servers.tandem]\nurl = "${OLD}"\n"""\n[mcp_servers]\ntandem.url = "${OLD}"\n`,
    ],
  ])("leaves %s to the user", (_name, text) => {
    expect(set(text)).toEqual({ outcome: "manual" });
  });
});

describe("removeCodexEntry", () => {
  it.each([
    ["alone", ""],
    ["after the user's settings", USER],
    ["with CRLF", "a = 1\r\n"],
    ["under an explicit parent", "[mcp_servers]\n"],
  ])("undoes an add %s", (_name, before) => {
    const added = set(before);
    if (added.outcome !== "changed") throw new Error("add refused");
    expect(remove(added.text)).toEqual({ outcome: "changed", text: before });
  });

  it("takes every sub-table, and leaves the next table its comment", () => {
    expect(
      remove(`a = 1

[mcp_servers.tandem.tools.tandem_edit]
approval_mode = "prompt"

# about tui
[tui]
b = 2

[mcp_servers.tandem]
url = "${URL}"
`),
    ).toEqual({ outcome: "changed", text: "a = 1\n\n# about tui\n[tui]\nb = 2\n" });
  });

  it("does nothing without an entry, and refuses a spelling it can't cut out", () => {
    expect(remove(USER)).toEqual({ outcome: "unchanged" });
    expect(remove(`mcp_servers.tandem.url = "${URL}"\n`)).toEqual({ outcome: "manual" });
  });
});

describe("codexHandEdit", () => {
  const how = (text: string, canWrite = true) => codexHandEdit(open(text), URL, canWrite);

  it("asks for nothing when Tandem can do it, or has", () => {
    expect(how(USER)).toBeUndefined();
    expect(how(codexEntryLines(URL), false)).toBeUndefined();
    expect(how(codexEntryLines(OLD))).toBeUndefined();
  });

  it("gives lines to add only where Codex can still read the file afterwards", () => {
    expect(how(USER, false)).toEqual({ blocked: true, how: "add" });
    expect(stateOf(`${USER}\n${codexEntryLines(URL)}`)?.asksBefore).toEqual([]);

    for (const servers of ["", 'foo = { command = "x" }, ']) {
      expect(how(`mcp_servers = { ${servers.replace(", ", "")} }\n`)).toEqual({
        blocked: true,
        how: "add-inline",
      });
      expect(stateOf(`mcp_servers = { ${servers}${codexInlineEntry(URL)} }\n`)).toEqual(
        stateOf(codexEntryLines(URL)),
      );
    }

    const bare = `[mcp_servers.tandem]\nurl = "${URL}"\n`;
    expect(how(bare)).toEqual({ blocked: false, how: "approve" });
    expect(stateOf(`${bare}\n${codexApprovalLines()}`)?.asksBefore).toEqual([]);
  });

  it.each([
    [
      "a command, which can't sit beside an address",
      '[mcp_servers.tandem]\ncommand = "npx"\n',
      true,
    ],
    ["an old address on one line", `[mcp_servers]\ntandem = { url = "${OLD}" }\n`, true],
    ["one line without the approvals", `[mcp_servers]\ntandem = { url = "${URL}" }\n`, false],
    [
      "a tool set to ask, whose table can't be written twice",
      `[mcp_servers.tandem]\nurl = "${URL}"\n[mcp_servers.tandem.tools.tandem_reply]\napproval_mode = "prompt"\n`,
      false,
    ],
  ])("says to start the entry over for %s", (_name, text, blocked) => {
    expect(how(text)).toEqual({ blocked, how: "start-over" });
  });
});

describe("codexEntryState", () => {
  const entry = (rest: string) => stateOf(`[mcp_servers.tandem]\nurl = "${URL}"\n${rest}`);

  it("says a bare entry asks before every reply", () => {
    expect(entry("")).toMatchObject({
      asksBefore: [...CODEX_REPLY_TOOLS],
      editsWithoutAsking: false,
    });
    expect(entry(codexApprovalLines())).toMatchObject({ asksBefore: [] });
  });

  it("says a server-wide approval also covers edits, unless the tool says otherwise", () => {
    const wide = 'default_tools_approval_mode = "approve"\n';
    expect(entry(wide)).toMatchObject({ asksBefore: [], editsWithoutAsking: true });
    expect(
      entry(
        `${wide}[mcp_servers.tandem.tools]\ntandem_edit = { approval_mode = "prompt" }\ntandem_reply = { approval_mode = "prompt" }\n`,
      ),
    ).toMatchObject({ asksBefore: ["tandem_reply"], editsWithoutAsking: false });
  });

  it.each(["prompt", "writes"])("says a default of %s stops Codex at its inbox", (mode) => {
    const wide = `default_tools_approval_mode = "${mode}"\n`;
    expect(entry(`${wide}${codexApprovalLines()}`)?.asksBefore).toEqual([...CODEX_READ_TOOLS]);
    const all = [...CODEX_READ_TOOLS, ...CODEX_REPLY_TOOLS];
    expect(entry(`${wide}${codexApprovalLines(all)}`)?.asksBefore).toEqual([]);
  });

  it("reports needed tools the settings hide", () => {
    expect(entry('disabled_tools = ["tandem_checkInbox"]\n')?.hidden).toEqual([
      "tandem_checkInbox",
    ]);
    expect(entry('disabled_tools = ["tandem_reply"]\n')?.hidden).toEqual(["tandem_reply"]);
    expect(entry('enabled_tools = ["tandem_comment"]\n')?.hidden).toEqual(
      [...CODEX_READ_TOOLS, ...CODEX_REPLY_TOOLS].filter((tool) => tool !== "tandem_comment"),
    );
    expect(entry("[mcp_servers.tandem.tools.tandem_comment]\nenabled = false\n")?.hidden).toEqual([
      "tandem_comment",
    ]);
  });

  it("reports an entry that is off, runs a command, or stops Codex starting", () => {
    expect(entry("enabled = false\n")).toMatchObject({ disabled: true });
    expect(stateOf('[mcp_servers.tandem]\ncommand = "npx"\n')?.transport).toBe("command");
    expect(stateOf("[mcp_servers.tandem]\n")?.transport).toBe("unusable");
    expect(stateOf(USER)).toBeUndefined();
  });
});

describe("readCodexConfigText", () => {
  it("never passes on the parser's message, which quotes the file", () => {
    const text = '[mcp_servers.other.env]\nKEY = "s3cret"\nbroken = = 1\n';
    expect(readCodexConfigText(Buffer.from(text))).toEqual({ state: "malformed" });
  });

  it("refuses bytes that are not UTF-8", () => {
    expect(readCodexConfigText(Buffer.from([0x61, 0x3d, 0x22, 0xff, 0x22]))).toEqual({
      state: "malformed",
    });
  });
});
