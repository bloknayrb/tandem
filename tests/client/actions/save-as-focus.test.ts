/** Save As hands the focus to the editor only when it made a file of the document. */
import { afterEach, expect, it, vi } from "vitest";
import { triggerSaveAs } from "../../../src/client/actions/builtin.svelte.js";
import { takeHandedFocus } from "../../../src/client/editor/focus-handover.js";
import { API_SAVE } from "../../../src/shared/api-paths.js";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: async () => "/notes/a.md" }));

afterEach(() => vi.unstubAllGlobals());

const reply =
  (body: object, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });

it.each<[string, () => Promise<Response>, boolean]>([
  ["saved", reply({ data: { status: "saved" } }), true],
  ["refused", reply({ message: "No." }, 409), false],
  ["not written", reply({ data: { status: "error" } }), false],
  ["no answer", () => Promise.reject(new Error("down")), false],
])("%s", async (_, answer, handed) => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const save = vi.fn(answer);
  vi.stubGlobal("fetch", (url: string) => (url.includes(API_SAVE) ? save() : reply({})()));
  expect(await triggerSaveAs({ activeDocId: "doc-1", notify: () => {} })).toBe(handed);
  expect(save).toHaveBeenCalledOnce();
  expect(takeHandedFocus("doc-1")).toBe(handed);
});
