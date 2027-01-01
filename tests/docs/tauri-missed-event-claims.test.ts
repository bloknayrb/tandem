import { describe, expect, it } from "vitest";
import { SRC_FILES } from "../helpers/src-tree.js";
import { rustSources } from "./rust-sources.js";

/**
 * Tauri drops an event nobody listens to, and the window listens only some time
 * after it opens or reloads. "tandem://update-available" had no answer for that,
 * so an update found early showed no bar until the next start or 8-hour check.
 *
 * So every event the app sends is listed here, with the command that gives a late
 * window the same news, or the reason that a missed one does no harm or is accepted. An event
 * that is not listed fails, which is the moment to ask what happens when it is
 * missed.
 */
const EVENTS: Record<
  string,
  { askWith: string } | { missedIsFine: string } | { accepted: string }
> = {
  "tandem://update-available": { askWith: "get_available_update" },
  "startup-file-rejected": { askWith: "get_startup_rejection" },
  "pending-update-hint": { askWith: "get_pending_update_hint" },
  "context-menu-action": { missedIsFine: "the window itself has just asked for the menu" },
  "notification-activated": { missedIsFine: "the click still brings the window forward" },
  "open-integration-wizard": { missedIsFine: "the tray item can be clicked again" },
  "sidecar-restarted": { missedIsFine: "a notice that something recovered; nothing to do" },
  "sidecar-restart-failed": {
    missedIsFine: "the window still shows that it is disconnected",
  },
  "tandem://update-stopping": {
    accepted:
      "a window that is still loading when an install starts isn't locked, and the app goes on " +
      "after READY_LIMIT, so what is typed in those seconds can be lost",
  },
  "tandem://update-failed": { missedIsFine: "only a window that heard update-stopping needs it" },
};

const sources = rustSources().map(({ code }) => code);

/** The `_to` forms take whom to tell first, and then the event. */
const EMIT = /\.emit(?:_str)?(?:_to\(\s*[^,]+,|(?:_filter)?\()\s*([^,]+),/g;

/** The name in each `.emit(…)`: a literal, or a constant of any Rust file. */
function emitted(): { names: Set<string>; unread: string[] } {
  const constants = new Map(
    sources.flatMap((text) =>
      [...text.matchAll(/\bconst (\w+): &str =\s*"([^"]+)"/g)].map((m) => [m[1], m[2]] as const),
    ),
  );
  const names = new Set<string>();
  const unread: string[] = [];
  for (const text of sources) {
    for (const [call, argument] of text.matchAll(EMIT)) {
      const name = argument.match(/^"([^"]+)"$/)?.[1] ?? constants.get(argument.trim());
      if (name) names.add(name);
      else unread.push(call);
    }
  }
  return { names, unread };
}

it("reads the event, not whom it is for", () => {
  const calls = [
    'a.emit("e", 1)',
    'a.emit_to("main", "e", 1)',
    'a.emit_str_to(EventTarget::any(), "e", s)',
    'a.emit_str("e", s)',
    'a.emit_filter(\n  "e", 1, f)',
  ];
  expect(calls.map((call) => [...call.matchAll(EMIT)][0]?.[1])).toEqual(calls.map(() => '"e"'));
});

describe("an event sent before the window listens", () => {
  it("is listed here, with what makes up for it", () => {
    const { names, unread } = emitted();
    expect(unread, "an emit whose event name this test cannot read").toEqual([]);
    expect([...names].sort()).toEqual(Object.keys(EVENTS).sort());
  });

  it("can be asked for, where the list names a command, and the window does ask", () => {
    const client = [...SRC_FILES].filter(([rel]) => rel.startsWith("src/client/"));
    for (const [event, answer] of Object.entries(EVENTS)) {
      if (!("askWith" in answer)) continue;
      // That the command exists: tauri-command-registration-claims.test.ts.
      const asks = client.filter(
        ([, text]) => text.includes(`"${answer.askWith}"`) && text.includes(`"${event}"`),
      );
      expect(asks.length, `nothing asks for ${event} with ${answer.askWith}`).toBeGreaterThan(0);
    }
  });
});
