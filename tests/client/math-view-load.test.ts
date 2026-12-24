import { Editor } from "@tiptap/core";
import { afterEach, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { MathViewExtension } from "../../src/client/editor/extensions/math-view";
import { PmdViewExtension } from "../../src/client/editor/extensions/pmd-view";
import { loadKatex } from "../../src/client/editor/utils/math-render";

vi.mock("../../src/client/editor/utils/math-render", async (original) => ({
  ...(await original<object>()),
  loadKatex: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("asks for KaTeX again after a failed load, but not on every keystroke", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const load = vi.mocked(loadKatex).mockRejectedValue(new Error("offline"));
  const getFormat = () => "md";
  const editor = new Editor({
    element: document.createElement("div"),
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "$x$ a" }] }],
    },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat }),
      MathViewExtension.configure({ getFormat }),
    ],
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(1);

  editor.commands.insertContentAt(6, "b");
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(10_000);
  editor.commands.insertContentAt(6, "b");
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(2);
  editor.destroy();
});
