#!/bin/bash
# Два прогона одновременно в двух разных сессиях: проверяем, что api_server их не сериализует.
set -u
K="Authorization: Bearer $(grep -h '^API_SERVER_KEY=' /root/.hermes/.env | cut -d= -f2)"
B=http://127.0.0.1:8642
start=$(date +%s)

for S in par_a par_b; do
  curl -s -o /dev/null -X POST $B/api/sessions -H "$K" -H 'Content-Type: application/json' \
    -d "{\"id\":\"$S\",\"title\":\"parallel $S\"}"
done

run() {
  local sid=$1 prompt=$2 out=$3
  local r rid
  r=$(curl -s -m 20 -X POST $B/v1/runs -H "$K" -H 'Content-Type: application/json' \
        -d "{\"input\":\"$prompt\",\"session_id\":\"$sid\"}")
  rid=$(echo "$r" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("run_id",""))')
  curl -sN -m 180 "$B/v1/runs/$rid/events" -H "$K" > "$out"
}

run par_a "Выполни bash: sleep 12; echo done-a" /root/hermes-lite/par_a.txt &
run par_b "Выполни bash: sleep 12; echo done-b" /root/hermes-lite/par_b.txt &
wait

end=$(date +%s)
echo "всего секунд: $((end-start))"
for f in /root/hermes-lite/par_a.txt /root/hermes-lite/par_b.txt; do
  echo "== $f"
  python3 - "$f" <<'EOF'
import json,sys
evs=[]
for line in open(sys.argv[1]):
    if line.startswith('data:'):
        try: evs.append(json.loads(line[5:].strip()))
        except Exception: pass
print(" события:", [e.get('event') for e in evs])
txt=''.join(e.get('delta','') for e in evs if e.get('event')=='message.delta')
print(" ответ:", txt.strip()[:120].replace("\n"," "))
EOF
done
