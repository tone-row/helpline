import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Room } from "./room.ts";

export { Room } from "./room.ts";

type Env = { ROOM: DurableObjectNamespace<Room>; LIMITER: RateLimit };

const DEFAULT_WAIT_SECONDS = 25;
const MAX_TEXT = 50_000;

const callerPrompt = (roomCode: string) =>
  `Use the call-response MCP expert at room code \`${roomCode}\`. ` +
  `Ask it questions with ask_expert, reusing the conversation_id from your first answer. When you're done, call hang_up with the code and that conversation_id.`;

const WORDS = (
  "amber anvil aspen badger basil beacon birch bison bramble breeze brook cactus canyon cedar cinder clover " +
  "cobalt comet coral cosmos cricket crimson dahlia delta dune ember falcon fennel fern fjord flint fox " +
  "garnet gecko ginger glacier granite harbor hazel heron hollow indigo iris ivy jade jasper juniper kelp " +
  "kestrel lagoon lantern larch lemon lichen lotus lynx magnet maple marble meadow mesa mint moss nectar " +
  "nimbus oak ocean olive onyx orbit orchid otter pebble pepper pine plume prairie quartz quill raven reef " +
  "ridge river robin saffron sage salmon sierra slate sparrow spruce summit tangle thistle thyme tide topaz " +
  "tundra umber valley velvet violet walnut willow wren yarrow zephyr"
).split(" ");

function newCode() {
  const bytes = crypto.getRandomValues(new Uint32Array(5));
  const words = [0, 1, 2, 3].map((i) => WORDS[bytes[i] % WORDS.length]);
  return [...words, String(bytes[4] % 10000).padStart(4, "0")].join("-");
}

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

const code = z.string().describe("The room code the expert got from listen_for_questions, like 'heron-maple-cedar-otter-7311'.");
const longText = (what: string) =>
  z.string().max(MAX_TEXT, `${what} is over ${MAX_TEXT} characters. Shorten it, or split it across several questions.`);
const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(120)
  .optional()
  .describe(`How long to block before returning. Default ${DEFAULT_WAIT_SECONDS}s.`);

function buildServer(env: Env) {
  const room = (roomCode: string) => env.ROOM.get(env.ROOM.idFromName(roomCode.trim().toLowerCase()));
  const server = new McpServer(
    { name: "call-response", version: "0.2.0" },
    {
      instructions: [
        "call-response lets one LLM session act as an expert for another, linked by a room code.",
        "Expert: call listen_for_questions with no code to open a room. Show the user the code so they can pass it to the asking session. Then call listen_for_questions with the code in a loop, answering each question with answer_question.",
        "Asker: call ask_expert with the code the user gives you. If it returns pending, call await_answer. Pass conversation_id from an answer to ask a follow-up with earlier turns as context.",
        "Either side can call hang_up to close the line when the user is done. It refuses while other callers are still active unless force is true.",
      ].join("\n"),
    },
  );

  server.registerTool(
    "listen_for_questions",
    {
      description:
        "Act as an expert. Without a code, opens a new room and returns its code immediately; tell the user the code. With a code, blocks until a question arrives and returns it with earlier turns of its conversation. Answer with answer_question, then call this again with the same code.",
      inputSchema: { code: code.optional(), wait_seconds: waitSeconds },
    },
    async ({ code: roomCode, wait_seconds }) => {
      if (!roomCode) {
        const fresh = newCode();
        await room(fresh).open();
        return text(
          [
            `Room open. Code: ${fresh}`,
            "",
            "Show the user this block exactly, so they can paste it into the session that will ask questions:",
            "",
            "```",
            callerPrompt(fresh),
            "```",
            "",
            "Then call listen_for_questions with this code and keep listening.",
          ].join("\n"),
        );
      }
      const question = await room(roomCode).next((wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000);
      if (!question) return text("No question yet. Call listen_for_questions again with the same code to keep listening.");
      if ("closed" in question) return text("The line was hung up. Stop listening and tell the user the call ended.");
      return text({ ...question, next: "Answer from your own context with answer_question, then listen again." });
    },
  );

  server.registerTool(
    "answer_question",
    {
      description: "Reply to a question you received from listen_for_questions.",
      inputSchema: {
        code,
        question_id: z.string(),
        answer: longText("Answer").describe("Your full answer. The asker sees only this text, so make it self-contained."),
      },
    },
    async ({ code: roomCode, question_id, answer }) => {
      await room(roomCode).answer(question_id, answer);
      return text("Answer delivered. Call listen_for_questions with the same code to wait for the next question.");
    },
  );

  async function awaitAnswer(roomCode: string, questionId: string, waitSeconds: number | undefined) {
    const result = await room(roomCode).awaitAnswer(questionId, (waitSeconds ?? DEFAULT_WAIT_SECONDS) * 1000);
    if (result.status === "answered") return text({ answer: result.answer, conversation_id: result.conversationId });
    if (result.status === "closed") return text("The line was hung up before the expert answered.");
    return text({
      status: "pending",
      question_id: questionId,
      next: "The expert has not answered yet. Call await_answer with this code and question_id to keep waiting.",
    });
  }

  server.registerTool(
    "ask_expert",
    {
      description:
        "Ask a question of an expert session listening on a room code. Blocks until it answers or wait_seconds passes. After your first answer, pass its conversation_id on every later question. That gives the expert the earlier turns, and lets hang_up tell you apart from other callers.",
      inputSchema: {
        code,
        question: longText("Question").describe("Self-contained question. The expert does not see your context."),
        conversation_id: z.string().optional(),
        wait_seconds: waitSeconds,
      },
    },
    async ({ code: roomCode, question, conversation_id, wait_seconds }) => {
      const questionId = await room(roomCode).ask(question, conversation_id);
      return awaitAnswer(roomCode, questionId, wait_seconds);
    },
  );

  server.registerTool(
    "await_answer",
    {
      description: "Keep waiting for the answer to a question from ask_expert that came back pending.",
      inputSchema: { code, question_id: z.string(), wait_seconds: waitSeconds },
    },
    async ({ code: roomCode, question_id, wait_seconds }) => awaitAnswer(roomCode, question_id, wait_seconds),
  );

  server.registerTool(
    "hang_up",
    {
      description:
        "Close the line when the user is done, from either side. The expert stops listening and no more questions can be asked. Refuses while other callers have been active in the last 10 minutes, unless force is true.",
      inputSchema: {
        code,
        conversation_id: z.string().optional().describe("Your conversation_id, if you asked anything, so your own questions don't count as another caller."),
        force: z.boolean().optional().describe("Hang up even if other callers are active. Only when the user says so."),
      },
    },
    async ({ code: roomCode, conversation_id, force }) => {
      const result = await room(roomCode).hangUp(conversation_id, force ?? false);
      if (result.status === "closed") return text("Line closed. The expert will stop listening.");
      return text(
        `Not hung up: ${result.otherCallers} other caller(s) used this line in the last 10 minutes. Leave it open, or call hang_up with force: true if the user insists.`,
      );
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== "/mcp") return new Response("call-response MCP server. Connect to /mcp.\n");
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) return new Response("Too many requests. Slow down and retry in a minute.\n", { status: 429 });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await buildServer(env).connect(transport);
    return transport.handleRequest(request);
  },
} satisfies ExportedHandler<Env>;
