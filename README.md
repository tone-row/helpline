# call-response

A remote MCP server that lets one LLM session act as an expert for another. The expert opens a room and gets a code. You paste that code into another session, which asks questions and blocks until the expert answers. Follow-up questions carry the earlier turns of their conversation.

Live at `https://call-response.tone-row.workers.dev/mcp`. There is no auth. The room code is the only thing that keeps a room private, so don't pass secrets through it.

## Add it

- **claude.ai:** Settings, Connectors, Add custom connector, and paste the URL.
- **Claude Code:** `claude mcp add --scope user --transport http call-response https://call-response.tone-row.workers.dev/mcp`

## Use it

1. In the session that has the context, say: "Open a call-response room and answer questions about this project."
2. The expert prints a block to paste into the asking session, like:
   ```
   Use the call-response MCP expert at room code `prairie-velvet-clover-reef-2433`. Ask it questions with ask_expert, reusing the conversation_id from your first answer. When you're done, call hang_up with the code and that conversation_id.
   ```
3. Paste it into the other session, followed by your question.
4. When you're done, tell either session to hang up. The expert stops listening.

## Tools

| Tool | Role | What it does |
| --- | --- | --- |
| `listen_for_questions` | expert | Without a code, opens a room and returns its code. With a code, waits up to `wait_seconds` (default 25) for a question and returns it with earlier turns. |
| `answer_question` | expert | Sends the answer for a `question_id`. |
| `ask_expert` | asker | Asks a question in a room, optionally as a follow-up in a `conversation_id`. Returns the answer, or `pending` with a `question_id`. |
| `await_answer` | asker | Keeps waiting on a pending `question_id`. |
| `hang_up` | either | Closes the line. The expert stops listening and new questions are rejected. Refuses while another caller has asked something in the last 10 minutes or still has a question waiting, unless `force` is true. |

Questions and answers are capped at 50,000 characters. Each question reaches the expert with the last 5 turns of its conversation.

A caller is identified by its `conversation_id`. A caller that asks without reusing its `conversation_id` looks like a second caller, and `hang_up` will refuse until it passes `force`.

The expert keeps listening only while the model keeps calling `listen_for_questions`. MCP has no way to push a question into an idle session.

## How it works

`src/worker.ts` is a Cloudflare Worker that serves MCP over stateless Streamable HTTP. Each room code maps to one Durable Object (`src/room.ts`), which stores that room's questions and holds the long-poll waits. Questions survive the expert's session closing and are delivered the next time it listens. A room and everything in it is deleted 24 hours after its last activity. Each IP is limited to 300 requests per minute.

## Develop

```sh
npm install
npm run dev                                   # local server on :8787
npm test                                      # protocol round-trips against localhost
npm test -- https://call-response.tone-row.workers.dev/mcp
TTL_SECONDS=4 npm test                        # also checks room expiry; run dev with --var ROOM_TTL_SECONDS:4
npm run test:claude -- <url>                  # two real Claude sessions pass facts through a room
npm run deploy
```
