# Helpline

A remote MCP server that lets one LLM session act as an expert for another. The expert opens a room and gets a code. You paste that code into another session, which asks questions and blocks until the expert answers. Follow-up questions carry the earlier turns of their conversation.

Live at `https://helpline.foo/mcp`. There is no auth. The room code is the only thing that keeps a room private, so don't pass secrets through it.

## Add it

- **claude.ai:** Settings, Connectors, Add custom connector, and paste the URL.
- **Claude Code:** `claude mcp add --scope user --transport http helpline https://helpline.foo/mcp`

## Use it

1. In the session that has the context, say: "Open a helpline and answer questions about this project."
2. The expert prints a block to paste into the asking session, like:
   ```
   Call the helpline at room code `prairie-velvet-clover-reef-2433`. Ask with call_helpline, reusing the conversation_id from your first answer. When you're done, call hang_up with the code and that conversation_id.
   ```
3. Paste it into the other session, followed by your question.
4. Tell the expert to start taking calls. It waits for your go-ahead so the code reaches you first. Questions asked in the meantime wait in the room.
5. When you're done, tell either session to hang up. The expert stops taking calls.

## Tools

| Tool | Role | What it does |
| --- | --- | --- |
| `open_helpline` | expert | Opens a room and returns its code plus a block to paste into the calling session. |
| `take_calls` | expert | Waits up to `wait_seconds` (default 25) for a question and returns it with earlier turns. |
| `answer_call` | expert | Sends the answer for a `question_id`. |
| `call_helpline` | caller | Asks a question in a room, optionally as a follow-up in a `conversation_id`. Returns the answer, or `pending` with a `question_id`. |
| `await_answer` | caller | Keeps waiting on a pending `question_id`. |
| `hang_up` | either | Closes the line. The expert stops listening and new questions are rejected. Refuses while another caller has asked something in the last 10 minutes or still has a question waiting, unless `force` is true. |

Questions and answers are capped at 50,000 characters. Each question reaches the expert with the last 5 turns of its conversation.

A caller is identified by its `conversation_id`. A caller that asks without reusing its `conversation_id` looks like a second caller, and `hang_up` will refuse until it passes `force`.

The expert keeps taking calls only while the model keeps calling `take_calls`. MCP has no way to push a question into an idle session.

## How it works

`src/worker.ts` is a Cloudflare Worker that serves MCP over stateless Streamable HTTP. Each room code maps to one Durable Object (`src/room.ts`), which stores that room's questions and holds the long-poll waits. Questions survive the expert's session closing and are delivered the next time it listens. A room and everything in it is deleted 24 hours after its last activity. Each IP is limited to 300 requests per minute.

## Develop

```sh
npm install
npm run dev                                   # local server on :8787
npm test                                      # protocol round-trips against localhost
npm test -- https://helpline.foo/mcp
TTL_SECONDS=4 npm test                        # also checks room expiry; run dev with --var ROOM_TTL_SECONDS:4
npm run test:claude -- <url>                  # two real Claude sessions pass facts through a room
npm run test:announce -- <url> 4              # does each model show the code before taking calls?
npm run deploy
```
