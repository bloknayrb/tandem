import "./close-ways-out";
import mermaid from "mermaid";
import { type DrawRequest, drawDiagram, setUpMermaid } from "./draw-diagram";

/** Draws Mermaid diagrams away from the window, which can stop it (`diagrams.ts`). */

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<DrawRequest>) => void) | null;
  postMessage: (message: unknown) => void;
};

setUpMermaid(mermaid);
scope.onmessage = async ({ data }) => scope.postMessage(await drawDiagram(mermaid, data));
scope.postMessage("ready");
