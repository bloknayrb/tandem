---
tags: [spike, evidence, codex]
---

# Spike: can Tandem wake a Codex session the user opened?

**Date:** 2026-12-22
**Codex:** codex-cli `0.179.0` (npm), Linux x64
**Model:** a stand-in answering the Responses API on this computer. No OpenAI account was used.
**Answers:** whether ownership's `http` record for a Codex session can be woken at all (ADR-054's 2026-12-22 amendment)
**Not tested:** Windows, macOS, WSL, a real model, the Codex desktop app and IDE extension, `codex exec`, helper agents, any other Codex version. (Windows 11 with codex-cli 0.180.0 and a real account passed on 2026-12-24: an idle terminal answered a chat message after 18 s and a comment after 21 s.)

## Findings

**Yes, with `codex queue --thread <id> --message <text>`.**

| Question | Measured |
|---|---|
| Does it start a turn in an idle terminal the user opened? | Yes, and the turn shows in that terminal. |
| How does Tandem learn the thread id? | Codex puts `threadId` and `sessionId` in the `_meta` of every `tools/call`. They are equal in the user's own session, a new one (`/new`) and a resumed one. |
| How does it name itself? | `clientInfo.name` is `codex-mcp-client`. It opens `GET /mcp` and sends `DELETE` on exit. |
| What does exit 0 mean? | The message was stored. It says nothing about a turn: one stored for a closed session runs when that session is resumed. |
| When does a closed or replaced session stop? | Codex keeps the thread, and its connection to Tandem, for about a minute (53 seconds after `/new` in one run). A message in that time runs a turn nobody sees. |
| Are Tandem's tools approved? | Not by default: each call asks. `default_tools_approval_mode = "approve"` on the server's entry allows them. |

## End to end

The real Codex terminal, a real Tandem server run from source, and an editor client on the real Yjs connection:

- a comment on a document Codex holds started a turn 2.6 seconds later, of which 2 are Tandem gathering a burst;
- a chat message did the same in 2.5 seconds;
- a comment made in Solo started nothing.
