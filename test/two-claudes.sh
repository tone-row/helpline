#!/usr/bin/env bash
set -euo pipefail
URL="${1:-http://localhost:8787/mcp}"
DIR="$(mktemp -d)"
echo "{\"mcpServers\":{\"call-response\":{\"type\":\"http\",\"url\":\"$URL\"}}}" > "$DIR/mcp.json"
TOOLS="mcp__call-response__listen_for_questions mcp__call-response__answer_question mcp__call-response__ask_expert mcp__call-response__await_answer mcp__call-response__hang_up"
run() { claude -p "$1" --mcp-config "$DIR/mcp.json" --strict-mcp-config --allowedTools $TOOLS --model claude-haiku-5-5 "${@:2}" < /dev/null; }

run "You are the expert for project Heron. Facts only you know: the staging deploy port is 7311 and the release branch is 'tern-2'. Call listen_for_questions with no code to open a room. Then keep listening and answering until the line is hung up, then say DONE." \
  --output-format stream-json --verbose > "$DIR/expert.log" 2>&1 &
EXPERT=$!

PASTE=""
for _ in $(seq 1 45); do
  PASTE=$(grep -oE 'Use the call-response MCP expert at room code [^"]*hang_up with the code and that conversation_id\.' "$DIR/expert.log" | head -1 | sed 's/\\`/`/g' || true)
  [ -n "$PASTE" ] && break
  sleep 2
done
[ -n "$PASTE" ] || { echo "expert never produced a caller prompt"; kill $EXPERT; exit 1; }
echo "pasted into asker: $PASTE"

ANSWER=$(run "$PASTE Find out the staging deploy port and release branch for project Heron, then hang up. Reply with just the port and branch.")
echo "asker said: $ANSWER"
wait $EXPERT
echo "expert said: $(grep -oE '"result":"[^"]*"' "$DIR/expert.log" | tail -1)"
[[ "$ANSWER" == *7311* && "$ANSWER" == *tern-2* ]] && echo "ok: asker learned the expert's facts" || { echo "FAIL"; exit 1; }
