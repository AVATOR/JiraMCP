import { limitsOf } from "../limits.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { respond } from "../results.js";
import type { CustomFieldMapping } from "../types.js";
import { rawFlag, READ_ONLY_ANNOTATIONS } from "./shared.js";

/** What a read tool produced: the data and the two ways of presenting it. */
export type ReadOutcome = {
  /** Payload returned as pretty JSON when the caller asks for `raw`. */
  data: unknown;
  /** Renders the Markdown form; called only when not raw. */
  render: () => string;
  /** The tool's structuredContent. */
  structured: Record<string, unknown>;
  /** Set to false for results without third-party text (default true). */
  untrusted?: boolean;
  /** Aliases added to raw issues. */
  customFields?: CustomFieldMapping[];
};

export type ReadToolSpec<Shape extends z.ZodRawShape> = {
  name: string;
  title: string;
  description: string;
  /** Arguments of the tool; the `raw` flag is added after them. */
  input?: Shape;
  /** Zod shape of the structuredContent. */
  output: z.ZodRawShape;
  run: (args: z.infer<z.ZodObject<Shape>> & { raw?: boolean }) => Promise<ReadOutcome>;
};

/**
 * Registers a read-only tool: applies the read-only annotations and the `raw` flag and turns the
 * outcome of `run` into the tool result (Markdown or raw JSON, plus structuredContent).
 *
 * @param server MCP server to add the tool to.
 * @param spec Name, texts, schemas and the function that loads and presents the data.
 */
export function defineReadTool<Shape extends z.ZodRawShape>(server: McpServer, spec: ReadToolSpec<Shape>) {
  server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      annotations: READ_ONLY_ANNOTATIONS,
      outputSchema: spec.output,
      inputSchema: { ...spec.input, raw: rawFlag }
    },
    async (args) => {
      const input = args as z.infer<z.ZodObject<Shape>> & { raw?: boolean };
      const { data, render, structured, untrusted, customFields } = await spec.run(input);
      return respond(input.raw, data, () => render(), {
        untrusted,
        customFields,
        structured,
        maxChars: limitsOf(server).maxResponseChars
      });
    }
  );
}
