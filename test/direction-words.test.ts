import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeProject } from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";
import { traceDirectionOf } from "../src/domain/structural.js";
import { createSemanticTrellisMcpServer } from "../src/mcp/server.js";

let root: string;
let client: Client;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "semantic-trellis-direction-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "index.ts"), "export function value(): number { return 1; }\n", "utf8");
  await writeFile(
    join(root, "src", "caller.ts"),
    'import { value } from "./index.js";\nexport function caller(): number { return value(); }\n',
    "utf8",
  );
  await initializeProject(root);
  const server = createSemanticTrellisMcpServer(root);
  client = new Client({ name: "semantic-trellis-direction-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Traced {
  isError: boolean;
  text: string;
  direction?: string;
  symbols?: string[];
}

async function trace(query: string, direction?: string): Promise<Traced> {
  const result = await client.callTool({
    name: "semantic_trellis_trace",
    arguments: { query, includeBody: false, ...(direction === undefined ? {} : { direction }) },
  });
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  const text = first?.type === "text" ? first.text ?? "" : "";
  if (result.isError === true) return { isError: true, text };
  const parsed = JSON.parse(text) as { trace: { direction: string; symbols: Array<{ id: string }> } };
  return {
    isError: false,
    text,
    direction: parsed.trace.direction,
    symbols: parsed.trace.symbols.map((symbol) => symbol.id),
  };
}

describe("a word for a direction", () => {
  it("means the direction it plainly names", () => {
    for (const word of ["incoming", "in", "callers", "caller", "up", "upstream", "inbound", "dependents"]) {
      expect(traceDirectionOf(word)).toBe("incoming");
    }
    for (const word of ["outgoing", "out", "callees", "callee", "down", "downstream", "outbound", "dependencies"]) {
      expect(traceDirectionOf(word)).toBe("outgoing");
    }
    for (const word of ["both", "all", "either", "bidirectional"]) {
      expect(traceDirectionOf(word)).toBe("both");
    }
    expect(traceDirectionOf(" Callees ")).toBe("outgoing");
    // A word that could mean either side names none.
    for (const word of ["", "calls", "references", "sideways", "incoming,outgoing"]) {
      expect(traceDirectionOf(word)).toBeNull();
    }
  });

  it("is taken by the trace tool, which still declares the three names", async () => {
    const tools = (await client.listTools()).tools;
    for (const name of ["semantic_trellis_trace", "semantic_trellis_graph"]) {
      const declared = tools.find((tool) => tool.name === name)?.inputSchema.properties?.direction;
      expect(declared).toEqual({ default: "both", type: "string", enum: ["incoming", "outgoing", "both"] });
    }

    const callee = "src/index.ts#function:value";
    const caller = "src/caller.ts#function:caller";
    for (const word of ["out", "callees", "Outgoing"]) {
      const result = await trace("caller", word);
      expect(result.direction).toBe("outgoing");
      expect(result.symbols).toEqual([caller, callee]);
    }
    for (const word of ["in", "callers"]) {
      const result = await trace("value", word);
      expect(result.direction).toBe("incoming");
      expect(result.symbols).toEqual([callee, caller]);
    }
    // What a tool does without a direction is unchanged.
    expect((await trace("value")).direction).toBe("both");

    const refused = await trace("value", "sideways");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('"incoming"|"outgoing"|"both"');
  });

  it("is taken by the graph tool", async () => {
    const result = await client.callTool({
      name: "semantic_trellis_graph",
      arguments: { direction: "dependents" },
    });
    expect(result.isError).not.toBe(true);
  });

  it("is taken by the CLI", async () => {
    const lines: string[] = [];
    const io = { out: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };

    expect(await runCli(["trace", "caller", root, "--direction", "callees"], io)).toBe(0);
    expect(lines[0]).toBe('Trace "caller": 2 symbols, 1 edges.');

    lines.length = 0;
    expect(await runCli(["trace", "caller", root, "--direction", "sideways"], io)).not.toBe(0);
    expect(lines.join("\n")).toContain("--direction must be incoming, outgoing, or both.");
  });
});
