import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Reader } from "../read.js";
import { type LocalTool, localTool, READ_ONLY } from "./local-tool.js";

/** Sent at initialize: how to read every result, so no tool description has to repeat it. */
export const INSTRUCTIONS = `\
Louie's TextNow texts, archived from three sources: his phone's notifications (incoming texts only, best effort), HAR exports of textnow.com he makes by hand (about 21 days, both directions), and TextNow's own data export.

The archive is incomplete by design, and results say exactly where. Every result that returns messages lists "periods" first:
- "complete": an import proves no message is missing in [from, to] ("proven_complete_by" lists which, and what each covers). A message absent from a complete period did not exist.
- "incomplete": nothing proves this stretch complete. Its messages are real, but absence means nothing: texts Louie sent and notifications that never fired are not here.
"from": null is the start of the conversation, "to": null is now. Each message's "p" names its period. "seen_in" says which imports saw the message ("notif#N" is a phone notification).

So an empty search result is evidence only for the complete periods it lists. Searching all conversations uses only coverage that applies to every conversation; pass "contact" to use what is proven for that one conversation.`;

const when = { type: "string", description: "ISO 8601 time" };
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false });
const json = (value: unknown) => JSON.stringify(value, null, 1);

export function tools(reader: Reader): LocalTool[] {
  return [
    localTool({
      name: "read_conversation",
      description: "One conversation, newest page first (messages oldest to newest within the page), with its periods. " +
        "contact: a number in any format, a short code, or part of a contact name.",
      inputSchema: object({
        contact: { type: "string" },
        before: { ...when, description: "Page back: only messages before this time (from page.older.before)" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50" },
      }, ["contact"]),
      annotations: READ_ONLY,
    }, async (a) => json(await reader.conversation(a.contact as string, a as { before?: string; limit?: number }))),

    localTool({
      name: "search_texts",
      description: "Full-text search, newest first; every word must appear. Returns the periods searched and hits with snippets.",
      inputSchema: object({
        query: { type: "string" },
        contact: { type: "string", description: "Limit to one conversation (number or name)" },
        since: when,
        until: when,
        before: { ...when, description: "Page back (from page.older.before)" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20" },
      }, ["query"]),
      annotations: READ_ONLY,
    }, async (a) => json(await reader.search(a.query as string, a))),

    localTool({
      name: "list_conversations",
      description: "Conversations by most recent message held, with message counts and the latest text.",
      inputSchema: object({
        before: { ...when, description: "Page back (from page.older.before)" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50" },
      }),
      annotations: READ_ONLY,
    }, async (a) => json(await reader.conversations(a))),

    localTool({
      name: "recent",
      description: "Every message sighting recorded after a cursor, in the order recorded, for following new texts " +
        "across sessions. Keep next_after_seq. Each item carries its period_status.",
      inputSchema: object({
        after_seq: { type: "integer", minimum: 0, description: "Default 0" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 100" },
      }),
      annotations: READ_ONLY,
    }, async (a) => json(await reader.recent((a.after_seq as number) ?? 0, (a.limit as number) ?? 100))),

    localTool({
      name: "archive_status",
      description: "Counts, every import, the periods for all conversations, and days since complete coverage ended " +
        "(how stale the last HAR is).",
      inputSchema: object({}),
      annotations: READ_ONLY,
    }, async () => json(await reader.status())),
  ];
}

export function buildServer(reader: Reader): Server {
  const local = new Map(tools(reader).map((t) => [t.definition.name, t]));
  const server = new Server(
    { name: "textnow-archive", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...local.values()].map((t) => t.definition) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = local.get(request.params.name);
    if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }], isError: true };
    return tool.call(request.params.arguments ?? {});
  });
  return server;
}
