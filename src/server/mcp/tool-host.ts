import type { McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { type ZodRawShape, z } from "zod";
import type { McpToolResult, ToolCallExtra } from "./response.js";

type ToolBody<Shape extends ZodRawShape> = (
  // Mapped, not `z.infer<z.ZodObject<Shape>>`: that reads `unknown` for a key
  // the shape itself holds conditionally (`tandem_save`'s `allowImageLoss`).
  args: { [Key in keyof Shape]: z.output<NonNullable<Shape[Key]>> },
  extra?: ToolCallExtra,
) => Promise<McpToolResult>;

/**
 * What the `register*Tools` functions register on.
 *
 * MCP SDK v2 removed `McpServer.tool(name, description, shape, handler)`
 * (#1505). Tandem keeps that form for the tools with no output schema: the
 * suites that derive the tool set from source read `server.tool("tandem_…"`,
 * and it is one adapter instead of an edit at every registration.
 */
export interface ToolHost {
  registerTool: McpServer["registerTool"];
  tool<Shape extends ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    cb: ToolBody<Shape>,
  ): void;
  tool<Shape extends ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    annotations: ToolAnnotations,
    cb: ToolBody<Shape>,
  ): void;
}

export function toolHost(server: McpServer): ToolHost {
  return {
    registerTool: server.registerTool.bind(server),
    tool<Shape extends ZodRawShape>(
      name: string,
      description: string,
      shape: Shape,
      ...rest: [ToolBody<Shape>] | [ToolAnnotations, ToolBody<Shape>]
    ): void {
      const [annotations, cb] = rest.length === 2 ? rest : [undefined, rest[0]];
      server.registerTool(
        name,
        { description, inputSchema: z.object(shape), ...(annotations ? { annotations } : {}) },
        // The SDK's callback type is conditional on the schema, which TypeScript
        // cannot resolve while `Shape` is still generic.
        cb as unknown as Parameters<McpServer["registerTool"]>[2],
      );
    },
  };
}
