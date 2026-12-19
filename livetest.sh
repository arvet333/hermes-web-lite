#!/bin/bash
# Проверка потока событий при подписке «сразу после старта прогона».
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
K="Authorization: Bearer $(grep -h '^API_SERVER_KEY=' $HOME/.hermes/.env | cut -d= -f2)"
B=http://127.0.0.1:8642
R=$(curl -s -m 20 -X POST $B/v1/runs -H "$K" -H 'Content-Type: application/json' \
      -d "{\"input\":\"$1\",\"session_id\":\"$2\"}")
echo "start: $R"
RID=$(echo "$R" | python3 -c 'import sys,json;print(json.load(sys.stdin)["run_id"])')
curl -sN -m 180 "$B/v1/runs/$RID/events" -H "$K" > "$DIR/live2.txt" &
SSE=$!
wait $SSE
python3 - "$DIR/live2.txt" <<'EOF'
import json, sys
evs=[]
for line in open(sys.argv[1]):
    if line.startswith('data:'):
        try: evs.append(json.loads(line[5:].strip()))
        except Exception: pass
print("events:", [e.get('event') for e in evs])
txt=''.join(e.get('delta','') for e in evs if e.get('event')=='message.delta')
print("deltas:", len(txt), "chars |", txt[:160].replace("\n"," "))
for e in evs:
    if e.get('event') in ('assistant.completed','run.completed'):
        print(e.get('event'), "=> content:", str(e.get('content'))[:100].replace("\n"," "), "| completed:", e.get('completed'))
EOF
