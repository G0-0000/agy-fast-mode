/**
 * Standalone NDJSON JSON-RPC 2.0 MCP stdio server for AFT (Agent Foundational Toolkit).
 */
import readline from "node:readline";
import { AftSessionClient } from "./bridge.ts";
import { createAftTools } from "./tools.ts";

const SERVER_NAME = "aft-agy";
const SERVER_VERSION = "0.1.0";

const client = new AftSessionClient();
const tools = createAftTools(client.editMode, {
  revisionReads: client.revisionReads,
  githubRead: client.githubRead,
});
const toolMap = new Map(tools.map((t) => [t.name, t]));

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id: unknown, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id: unknown, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  const id = msg.id;
  const method = msg.method;
  const params = (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {}) as Record<string, unknown>;

  if (typeof method !== "string" || method.length === 0) {
    if (id !== undefined) sendError(id, -32600, "Invalid Request: method must be a non-empty string");
    return;
  }
  if (id === undefined) return;
  if (shuttingDown) {
    sendError(id, -32000, "Server is shutting down");
    return;
  }

  try {
    if (method === "initialize") {
      const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      sendResult(id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments
        : {}) as Record<string, unknown>;
      const tool = toolMap.get(name);
      if (!tool) {
        sendError(id, -32602, `Unknown tool: ${name}`);
        return;
      }
      try {
        const res = await tool.execute(args, client, process.cwd());
        sendResult(id, {
          content: [{ type: "text", text: res.text }],
          ...(res.isError ? { isError: true } : {}),
        });
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        sendResult(id, {
          content: [{ type: "text", text: `Tool '${name}' failed: ${text}` }],
          isError: true,
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.race([
    client.close().catch(() => {}),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      timer.unref?.();
    }),
  ]);
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }
  void handleRequest(parsed as Record<string, unknown>).catch((err) => {
    sendError(null, -32603, err instanceof Error ? err.message : String(err));
  });
});
rl.on("close", () => {
  void shutdown();
});
