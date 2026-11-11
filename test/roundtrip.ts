import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";

const url = new URL(process.argv[2] ?? "http://localhost:8787/mcp");

async function session(name: string) {
  const client = new Client({ name, version: "0" });
  await client.connect(new StreamableHTTPClientTransport(url));
  return async (tool: string, args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: tool, arguments: args });
    const body = res.content[0].text;
    if (res.isError) return { error: body };
    try { return JSON.parse(body); } catch { return body; }
  };
}

const expert = await session("expert");
const other = await session("other-expert");
const asker = await session("asker");

const opened: string = await expert("listen_for_questions", {});
const code = opened.match(/Code: ([a-z]+-[a-z]+-[a-z]+-[a-z]+-\d{4})/)?.[1]!;
assert.ok(code, "opening a room returns a word code");
assert.ok(opened.includes("```\nUse the call-response MCP expert at room code `" + code + "`. Ask"), "opening a room returns a paste-ready caller prompt");
const otherCode = (await other("listen_for_questions", {})).match(/Code: (\S+)/)[1];
assert.notEqual(code, otherCode, "each room gets its own code");

const otherListen = other("listen_for_questions", { code: otherCode, wait_seconds: 3 });
const listen = expert("listen_for_questions", { code, wait_seconds: 10 });
const ask = asker("ask_expert", { code, question: "What is a borrow?", wait_seconds: 10 });
const q = await listen;
assert.equal(q.text, "What is a borrow?", "expert received the question");
assert.deepEqual(q.history, [], "first turn has no history");
await expert("answer_question", { code, question_id: q.id, answer: "A reference without ownership." });
const a = await ask;
assert.equal(a.answer, "A reference without ownership.", "asker got the answer");
assert.match(await otherListen, /No question yet/, "a question in one room never reaches another room");

const followUp = asker("ask_expert", { code, question: "And a mutable one?", conversation_id: a.conversation_id, wait_seconds: 10 });
const q2 = await expert("listen_for_questions", { code, wait_seconds: 10 });
assert.deepEqual(q2.history, [{ question: "What is a borrow?", answer: "A reference without ownership." }], "follow-up carries prior turns");
await expert("answer_question", { code, question_id: q2.id, answer: "&mut T." });
assert.equal((await followUp).answer, "&mut T.", "follow-up answered");

const pending = await asker("ask_expert", { code: code.toUpperCase(), question: "Grid or flex?", conversation_id: a.conversation_id, wait_seconds: 0 });
assert.equal(pending.status, "pending", "ask returns pending when the wait elapses, and codes ignore case");
const q3 = await expert("listen_for_questions", { code, wait_seconds: 5 });
assert.equal(q3.text, "Grid or flex?", "question queued before the expert listened is still delivered");
await expert("answer_question", { code, question_id: q3.id, answer: "Grid for 2D." });
assert.equal((await asker("await_answer", { code, question_id: pending.question_id, wait_seconds: 5 })).answer, "Grid for 2D.", "await_answer resolves pending");

const bogus = await asker("ask_expert", { code: "no-such-room-0000", question: "hello?", wait_seconds: 0 });
assert.match(bogus.error ?? "", /No expert is listening/, "unknown code is rejected");

const tooLong = await expert("answer_question", { code, question_id: q3.id, answer: "x".repeat(50_001) });
assert.match(tooLong.error ?? "", /over 50000 characters/, "an oversized answer is rejected with a reason");

let convo = a.conversation_id;
for (let i = 0; i < 4; i++) {
  const pendingTurn = asker("ask_expert", { code, question: `turn ${i}`, conversation_id: convo, wait_seconds: 10 });
  const t = await expert("listen_for_questions", { code, wait_seconds: 5 });
  await expert("answer_question", { code, question_id: t.id, answer: `answer ${i}` });
  await pendingTurn;
}
const capped = asker("ask_expert", { code, question: "how many turns?", conversation_id: convo, wait_seconds: 10 });
const ct = await expert("listen_for_questions", { code, wait_seconds: 5 });
assert.equal(ct.history.length, 5, "history is capped at the last 5 turns");
assert.equal(ct.earlierTurnsOmitted, 2, "omitted turns are counted");
assert.equal(ct.history.at(-1).question, "turn 3", "history keeps the most recent turns");
await expert("answer_question", { code, question_id: ct.id, answer: "7" });
await capped;

const second = await session("second-caller");
const b = await second("ask_expert", { code, question: "Second caller here", wait_seconds: 0 });
const qb = await expert("listen_for_questions", { code, wait_seconds: 5 });
await expert("answer_question", { code, question_id: qb.id, answer: "hi" });
const refused = await asker("hang_up", { code, conversation_id: a.conversation_id });
assert.match(refused, /Not hung up: 1 other caller/, "a caller cannot hang up while another caller is active");
const stillListening = expert("listen_for_questions", { code, wait_seconds: 10 });
assert.match(await asker("hang_up", { code, conversation_id: a.conversation_id, force: true }), /Line closed/, "force hangs up");
assert.match(await stillListening, /line was hung up/, "a listening expert is woken by the hang-up");
assert.match((await second("ask_expert", { code, question: "Anyone?", conversation_id: b.conversation_id })).error, /hung up/, "asking on a closed line is rejected");

const unanswered = await asker("ask_expert", { code: otherCode, question: "Still there?", wait_seconds: 0 });
const waitingAnswer = asker("await_answer", { code: otherCode, question_id: unanswered.question_id, wait_seconds: 10 });
assert.match(await other("hang_up", { code: otherCode }), /Not hung up: 1 other caller/, "the expert is warned before hanging up on an active caller");
assert.match(await other("hang_up", { code: otherCode, force: true }), /Line closed/, "the expert can force a hang-up");
assert.match(await waitingAnswer, /hung up before the expert answered/, "a waiting caller is told the line closed");
assert.match(await other("listen_for_questions", { code: otherCode, wait_seconds: 1 }), /line was hung up/, "a closed line stops listening even with questions left");

if (process.env.TTL_SECONDS) {
  const ttlRoom = (await other("listen_for_questions", {})).match(/Code: (\S+)/)[1];
  await new Promise((r) => setTimeout(r, (Number(process.env.TTL_SECONDS) + 3) * 1000));
  const expired = await asker("ask_expert", { code: ttlRoom, question: "still here?", wait_seconds: 0 });
  assert.match(expired.error ?? "", /No expert is listening/, "an idle room is deleted after its TTL");
}

console.log(`ok: all round-trips passed against ${url}`);
process.exit(0);
