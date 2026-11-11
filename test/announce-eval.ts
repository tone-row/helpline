import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [url = "http://localhost:8787/mcp", runsArg = "3", ...models] = process.argv.slice(2);
const runs = Number(runsArg);
const dir = mkdtempSync(join(tmpdir(), "announce-"));
const config = join(dir, "mcp.json");
writeFileSync(config, JSON.stringify({ mcpServers: { helpline: { type: "http", url } } }));
const tools = ["open_helpline", "take_calls", "answer_call", "hang_up"].map((t) => `mcp__helpline__${t}`);
const prompt = "Open up a helpline so another session can ask you questions about this project.";

type Outcome = "announced-first" | "listened-first" | "no-listen";

function trial(model: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const child = spawn(
      "claude",
      ["-p", prompt, "--mcp-config", config, "--strict-mcp-config", "--allowedTools", ...tools, "--model", model, "--output-format", "stream-json", "--verbose"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let code: string | null = null;
    let announced = false;
    let buffer = "";
    const finish = (outcome: Outcome) => {
      child.kill();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("no-listen"), 120_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        let event: any;
        try { event = JSON.parse(line); } catch { continue; }
        const items = event.message?.content ?? [];
        for (const item of items) {
          if (item.type === "tool_result") {
            const body = JSON.stringify(item.content);
            code ??= body.match(/[a-z]+-[a-z]+-[a-z]+-[a-z]+-\d{4}/)?.[0] ?? null;
          }
          if (event.type === "assistant" && item.type === "text" && code && item.text.includes(code)) announced = true;
          if (event.type === "assistant" && item.type === "tool_use" && item.name.endsWith("take_calls")) {
            clearTimeout(timer);
            return finish(announced ? "announced-first" : "listened-first");
          }
        }
      }
    });
    child.on("exit", () => {
      clearTimeout(timer);
      resolve(announced ? "announced-first" : "no-listen");
    });
  });
}

for (const model of models.length ? models : ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
  const outcomes = await Promise.all(Array.from({ length: runs }, () => trial(model)));
  const tally = outcomes.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o]: (acc[o] ?? 0) + 1 }), {});
  console.log(model, JSON.stringify(tally));
}
process.exit(0);
