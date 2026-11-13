#!/usr/bin/env bash
set -euo pipefail
URL="${1:-http://localhost:8787/mcp}"
MODEL="${MODEL:-claude-sonnet-5-5}"
DIR="$(mktemp -d)"
echo "{\"mcpServers\":{\"helpline\":{\"type\":\"http\",\"url\":\"$URL\"}}}" > "$DIR/mcp.json"
TOOLS="mcp__helpline__open_helpline mcp__helpline__take_calls mcp__helpline__answer_call mcp__helpline__call_helpline mcp__helpline__await_answer mcp__helpline__hang_up"
run() { claude -p "$1" --mcp-config "$DIR/mcp.json" --strict-mcp-config --allowedTools $TOOLS --model "$MODEL" "${@:2}" < /dev/null; }

run "You are the expert for project Heron. Facts only you know: the staging deploy port is 7311 and the release branch is 'tern-2'. Open up a helpline so another session can ask you about it." \
  --output-format stream-json --verbose > "$DIR/open.log" 2>&1
SESSION=$(grep -oE '"session_id":"[^"]+"' "$DIR/open.log" | head -1 | cut -d'"' -f4)
SHOWN=$(python3 -c "
import json,sys
for line in open('$DIR/open.log'):
    try: e=json.loads(line)
    except: continue
    if e.get('type')=='assistant':
        for c in e['message']['content']:
            if c.get('type')=='text': print(c['text'])
")
PASTE=$(echo "$SHOWN" | grep -oE 'Call the helpline at room code .*reusing the conversation_id from your first answer\.' | head -1 || true)
[ -n "$PASTE" ] || { echo "FAIL: expert did not show the user a caller block"; echo "$SHOWN"; exit 1; }
grep -q '"name":"mcp__helpline__take_calls"' "$DIR/open.log" && { echo "FAIL: expert started taking calls before the user said go"; exit 1; }
echo "user saw: $PASTE"

run "Start taking calls. Keep answering until the line is hung up, then say DONE." --resume "$SESSION" \
  --output-format stream-json --verbose > "$DIR/expert.log" 2>&1 &
EXPERT=$!

ANSWER=$(run "$PASTE Find out the staging deploy port and release branch for project Heron, then hang up. Reply with just the port and branch.")
echo "caller said: $ANSWER"
wait $EXPERT
echo "expert said: $(grep -oE '"result":"[^"]*"' "$DIR/expert.log" | tail -1)"
[[ "$ANSWER" == *7311* && "$ANSWER" == *tern-2* ]] && echo "ok: caller learned the expert's facts" || { echo "FAIL"; exit 1; }
