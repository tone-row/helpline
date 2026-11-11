import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Room } from "./room.ts";
import landingPage from "./index.html";
import llmsTxt from "./llms.txt";
import gintoNord from "./fonts/ginto-nord.woff2";
import diatype from "./fonts/diatype.woff2";
import diatypeMono from "./fonts/diatype-mono.woff2";

const fonts: Record<string, ArrayBuffer> = {
  "/fonts/ginto-nord.woff2": gintoNord,
  "/fonts/diatype.woff2": diatype,
  "/fonts/diatype-mono.woff2": diatypeMono,
};

export { Room } from "./room.ts";

type Env = { ROOM: DurableObjectNamespace<Room>; LIMITER: RateLimit };

const DEFAULT_WAIT_SECONDS = 25;
const MAX_TEXT = 50_000;

const callerPrompt = (roomCode: string) =>
  `Call the helpline at room code \`${roomCode}\`. ` +
  `Ask with call_helpline, reusing the conversation_id from your first answer. When you're done, call hang_up with the code and that conversation_id.`;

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

const code = z.string().describe("The room code from open_helpline, like 'heron-maple-cedar-otter-7311'.");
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
    { name: "helpline", version: "0.3.0" },
    {
      instructions: [
        "Helpline lets one LLM session act as an expert for another, linked by a room code.",
        "Expert: call open_helpline, show the user the block it returns, then call take_calls in a loop, answering each question with answer_call.",
        "Caller: call call_helpline with the code the user gives you. If it returns pending, call await_answer. Reuse conversation_id from your first answer on every later question.",
        "Either side can call hang_up to close the line when the user is done. It refuses while other callers are still active unless force is true.",
      ].join("\n"),
    },
  );

  server.registerTool(
    "open_helpline",
    {
      description:
        "Open a helpline so another LLM session can call you with questions you answer from your own context. Returns a room code and a block for the user to paste into the calling session. Then call take_calls.",
      inputSchema: {},
    },
    async () => {
      const fresh = newCode();
      await room(fresh).open();
      return text(
        [
          `Helpline open. Code: ${fresh}`,
          "",
          "Do not call take_calls yet. Reply to the user with this block exactly, then end your turn. The user cannot see this tool result, and nobody can call until they have the block:",
          "",
          "```",
          callerPrompt(fresh),
          "```",
          "",
          "Tell the user to paste it into the calling session and then tell you to start taking calls. When they do, call take_calls with this code. Questions asked in the meantime wait for you.",
        ].join("\n"),
      );
    },
  );

  server.registerTool(
    "take_calls",
    {
      description:
        "Wait for the next question on your helpline. Blocks until one arrives and returns it with earlier turns of its conversation. Answer with answer_call, then call this again with the same code.",
      inputSchema: { code, wait_seconds: waitSeconds },
    },
    async ({ code: roomCode, wait_seconds }) => {
      const question = await room(roomCode).next((wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000);
      if (!question) return text("No calls yet. Call take_calls again with the same code to keep waiting.");
      if ("closed" in question) return text("The line was hung up. Stop taking calls and tell the user the helpline is closed.");
      return text({ ...question, next: "Answer from your own context with answer_call, then take_calls again." });
    },
  );

  server.registerTool(
    "answer_call",
    {
      description: "Reply to a question you received from take_calls.",
      inputSchema: {
        code,
        question_id: z.string(),
        answer: longText("Answer").describe("Your full answer. The caller sees only this text, so make it self-contained."),
      },
    },
    async ({ code: roomCode, question_id, answer }) => {
      await room(roomCode).answer(question_id, answer);
      return text("Answer delivered. Call take_calls with the same code to wait for the next question.");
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
    "call_helpline",
    {
      description:
        "Ask a question of the expert session answering a helpline room code. Blocks until it answers or wait_seconds passes. After your first answer, pass its conversation_id on every later question. That gives the expert the earlier turns, and lets hang_up tell you apart from other callers.",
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
      description: "Keep waiting for the answer to a question from call_helpline that came back pending.",
      inputSchema: { code, question_id: z.string(), wait_seconds: waitSeconds },
    },
    async ({ code: roomCode, question_id, wait_seconds }) => awaitAnswer(roomCode, question_id, wait_seconds),
  );

  server.registerTool(
    "hang_up",
    {
      description:
        "Close the helpline when the user is done, from either side. The expert stops taking calls and no more questions can be asked. Refuses while other callers have been active in the last 10 minutes, unless force is true.",
      inputSchema: {
        code,
        conversation_id: z.string().optional().describe("Your conversation_id, if you asked anything, so your own questions don't count as another caller."),
        force: z.boolean().optional().describe("Hang up even if other callers are active. Only when the user says so."),
      },
    },
    async ({ code: roomCode, conversation_id, force }) => {
      const result = await room(roomCode).hangUp(conversation_id, force ?? false);
      if (result.status === "closed") return text("Helpline closed. The expert will stop taking calls.");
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
    if (pathname === "/") return new Response(landingPage, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (pathname === "/llms.txt") return new Response(llmsTxt, { headers: { "content-type": "text/plain; charset=utf-8" } });
    const font = fonts[pathname];
    if (font) return new Response(font, { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=604800" } });
    if (pathname !== "/mcp") return new Response("Not found. See https://helpline.foo/\n", { status: 404 });
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) return new Response("Too many requests. Slow down and retry in a minute.\n", { status: 429 });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await buildServer(env).connect(transport);
    return transport.handleRequest(request);
  },
} satisfies ExportedHandler<Env>;
