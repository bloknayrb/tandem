import type { Mermaid, MermaidError } from "mermaid";
import { gateSvg, TOO_LARGE } from "./gate-svg";

/** The worker's half: one diagram from its source to an image's address. */

export interface DrawRequest {
  source: string;
  dark: boolean;
  /** The color it stands on, as `#rrggbb`. */
  background: string;
}

export interface DrawnDiagram {
  src: string;
  width: number;
  height: number;
  /** The color it has to stand on, when its source picks a theme of its own. */
  paper?: string;
}

export type DiagramResult = DrawnDiagram | { error: string };

const MAX_SOURCE = 50_000;

/**
 * What a document's own text can't change: Mermaid ignores these keys there.
 * The source comes from any file the user opens.
 */
export function setUpMermaid(mermaid: Mermaid): void {
  mermaid.initialize({
    startOnLoad: false,
    // No links and no pictures from the web.
    securityLevel: "stricter",
    imageLabels: false,
    // An image can't use the page's fonts, so none of Tandem's.
    fontFamily: "system-ui, sans-serif",
    // Plain colors: the default's are CSS that the WebKit of an older macOS can't read.
    output: { cssVariables: false },
    limits: {
      maxSourceLength: MAX_SOURCE,
      maxEdges: 2_000,
      maxNodes: 2_000,
      maxDepth: 50,
      maxOutputLength: 1_000_000,
    },
  });
}

// The paper of Mermaid's own themes, not Tandem's: the picture on it is in fixed colors.
const WHITE = "#ffffff";
const BLACK = "#1f2020";

/**
 * A source that picks its theme gets that theme's own paper: Mermaid's `forest` on a
 * dark page is black on near black. One that sets only colors counts on the light theme.
 */
async function ownPaper(mermaid: Mermaid, source: string): Promise<string | undefined> {
  const { config } = await mermaid.parse(source);
  const colors = config.themeVariables;
  const theme = config.theme ?? (colors ? "default" : undefined);
  if (theme === undefined) return undefined;
  const own: unknown = colors?.background;
  if (typeof own === "string" && /^#[\da-f]{6}$/i.test(own)) return own;
  return /dark/.test(theme) || colors?.darkMode === true ? BLACK : WHITE;
}

function reason(err: unknown): string {
  const { code, shortMessage, message, line } = (err ?? {}) as Partial<MermaidError>;
  if (code === "LIMIT") return TOO_LARGE;
  if (code === "UNSUPPORTED_DIAGRAM") return "This does not start with a kind of Mermaid diagram.";
  const why = shortMessage || message || String(err);
  return line === undefined ? why : `Line ${line}: ${why}`;
}

export async function drawDiagram(mermaid: Mermaid, req: DrawRequest): Promise<DiagramResult> {
  try {
    const paper = await ownPaper(mermaid, req.source);
    const dark = paper === undefined ? req.dark : paper === BLACK;
    const { svg, width, height } = await mermaid.render("diagram", req.source, {
      config: {
        theme: dark ? "dark" : "default",
        themeVariables: { background: paper ?? req.background },
      },
    });
    const gated = gateSvg(svg, width, height);
    if ("error" in gated) return gated;
    // `data:`, not `blob:`: a blob opened in a tab of its own would run as Tandem's page.
    return { src: `data:image/svg+xml,${encodeURIComponent(gated.svg)}`, width, height, paper };
  } catch (err) {
    return { error: reason(err) };
  }
}
