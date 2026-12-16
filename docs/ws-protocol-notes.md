# `/api/ws` — заметки разведки (протокол `hermes-gateway-v1`)

Проверено на Hermes 0.23.x (коммит 2e0157dd, 2026-12-08) и нашем гейтвее с включённым `webapp`.
Авторитетный источник: `~/.hermes/hermes-agent/apps/shared/src/gateway-contract.openrpc.json`
(268 методов) и `apps/shared/src/node/gateway-client.ts` (их JS-клиент).

## Подключение

1. Тикет: `hermes gateway attach --json` (локальный процесс, ~2 с) →
   `{url: "ws://127.0.0.1:9120/api/ws", protocols: ["hermes-gateway-v1", "hermes-gateway-ticket.<T>"], ticket}`
   Тикет одноразовый, живёт 30 с → на каждое соединение (и на каждый reconnect) свой вызов.
2. WS handshake с `Sec-WebSocket-Protocol: hermes-gateway-v1, hermes-gateway-ticket.<T>`.
   Согласуется `hermes-gateway-v1` (`ws.subprotocol`). В Python: `websockets.asyncio.client.connect(url, subprotocols=protocols)`.
3. Сразу приходит нотификация `event` → `{"type": "gateway.ready", "payload": {skin, ...}}`.
   Ничего слать до неё не нужно.

## Кадры

Запрос: `{"jsonrpc":"2.0","id":1,"method":"session.list","params":{...}}`
Ответ: `{"jsonrpc":"2.0","id":1,"result":{...}}` либо `{"error":{"code":4001,"message":"invalid_params","data":{...}}}`
События (нотификации): `{"jsonrpc":"2.0","method":"event","params":{"type":"message.delta","payload":{...}}}`

## Что уже проверено живыми вызовами

| метод | параметры (минимум) | замечание |
|---|---|---|
| `runtime.describe` | `{}` | capabilities, skin, session_create.sources (`acp,cli,gui,oneshot,tool,tui`) |
| `session.list` | `{"scope":"stored","limit":200,"picker":true}` | строки: id, title, preview, last_reply, cwd, workspace, pinned, source, message_count, last_active_at. Дефолт без scope — `live` (только живые в гейтвее). `limit` 1..200, `picker` bool, `query`, `cursor` |
| `session.create` | `{"source":"gui","title":"...","client":{"name":"hermes-lite","version":"0.1.0","kind":"desktop"}}` | ответ: `session_id` (runtime) = `stored_session_id`. `kind` из `desktop|webapp|tui|mobile`, это только метка, не аутентификация |
| `prompt.submit` | `{"session_id":..., "text":..., "submission_id":"<uuid hex>"}` | **`submission_id` обязателен** (иначе 4001 invalid_params). Лишние неизвестные ключи тоже 4001. Ответ — `admission_id`, `status:"queued"` |
| `session.resume` | `{"session_id":"<stored id>"}` | прикрепляет к сохранённой сессии; в ответе `messages`, `message_count`, `subscription_id` |
| `session.interrupt` | `{"session_id":...}` | стоп |
| `command.dispatch` | `{"command":"/model ...", "session_id":...}` | слэш-команды |

`session.delete` по WS отвечает `-32601` (недоступен) — для чистки использовать CLI
`hermes sessions delete --yes <id>`.

## События прогона (по порядку)

`session.info` → `message.start` → `agent.step` → `thinking.delta` (текст «размышлений», может быть пустым) →
`message.delta` (`{"text": "...", "turn_id": ..., "segment": 0, "offset": N}` — куски ответа) →
`session.usage` (`model, input, output, reasoning, context_used, context_max, context_percent`) →
`message.complete` (`text`, `outcome: "completed"`, `usage`) → `session.info` (`running:false`).

Фоновые: `sessions.changed` (какие `session_ids` изменились — сигнал перечитать список),
`platforms.changed` (пустой payload). Их лучше не пробрасывать в UI как текст.

## Куда уходит ответ

Сессия, созданная через `session.create` (source `gui`/`local`), ход получает под локальным ключом, и ответ
уходит локальному клиенту — в логе `[Local] Sending response ... to local-<hash>`, в Telegram ничего.
Это то же поведение, что у нашего клиента на `api_server`.

## Открытые вопросы

- Сессии `local-*`, созданные по WS, в `session.list scope=stored` не попали (только в `live`),
  хотя в `state.db` есть. Разобраться при писании списка (вероятно, нужен `client`-binding / отдельный фид).
- `session.history` с нашими параметрами вернул пустой результат — параметры не те, смотреть схему в контракте.

## Скорость: тикет без CLI

`hermes gateway attach --json` на этой машине стартует **11–13 с** (тяжёлый импорт CLI),
поэтому тикет по нему на каждое соединение — неприемлемо. Вместо этого serve.py говорит
с control-сокетом гейтвея (`~/.hermes/gateway.sock`, одна JSON-строка на запрос):

- `{"protocol":1,"id":1,"verb":"identify"}` → в `result`: `api_origin`, `instance_id`,
  `served_profiles[0].profile_id` → из этого собирается `ws://<api_origin>/api/ws`;
- `{"protocol":1,"id":1,"verb":"session-ticket","params":{"profile_id":...,"instance_id":...,"purpose":"interactive"}}`
  → `result.ticket` (одноразовый, 30 с).

Подключение через прокси: **~0.04 с** вместо 12 с. CLI остался только запасным путём.

## Клиент

- `?api=1` — принудительно старый REST-транспорт; по умолчанию WS, с тихим откатом на
  REST, если сокет не поднялся или сессия чужая (`api_*` — `session.resume` даёт not_found).
- Новые чаты создаются только через WS (`session.create`, source `gui`) — сессии `api_*`
  гейтвей не резюмит. В списке/истории такие `local-*` сессии видны через api_server (общая база).
- `client`-метка: `{"name":"hermes-lite","version":"ver55","kind":"desktop"}` — version без
  пробелов! `"ver: 55"` → `session.create` отвечает 4001 invalid_params.
- `client.capabilities {server_requests:true}` после `gateway.ready` включает запросы
  approval/clarify; на прочие (sudo/secret) клиент отвечает -32601, чтобы агент не висел.
- События гейтвея несут `session_id` и `seq` в конверте `params`; payload — без них.

## Правила живого e2e (после инцидента)

`tests/e2e_live.mjs` гоняется против настоящего сервера и модели. Обязательно:
создать новую сессию через сокет, убедиться, что id начинается с `local-` и отличается от
открытой при старте, и **удалять только созданную** (иначе можно снести чужую сессию).
Случившееся: прогон ушёл в реальную `api_*` сессию и удалил её; восстановили из
еженедельного бэкапа `gdrive:hermes-backups/hermes-backup-YYYY-MM-DD-HHMMSS.zip`
(в архиве `state.db`; вставка строк `sessions`+`messages` из бэкапа триггерами обновляет FTS).

## После обновления 0.23 (проверено 16.12)

- **REST `/v1/runs` больше не пишет в чужие сессии.** `admit_api_steps` в
  `gateway/session_api_turn.py` пускает только `source in ('api_server','bot_room')`,
  иначе `AuthorityRefusal('permission_denied')` → HTTP 409. Т.е. телеграмную сессию
  из клиента можно вести ТОЛЬКО сокетом (`session.resume` → `prompt.submit`), и ответ
  гейтвей доставляет её «дому» — в тг-чат (`live.source`). Откат на REST остался для
  старых `api_*` сессий (там resume → not_found).
- **`session.steer` требует `execution_generation`** (int): берём из ответа
  `session.resume` (`execution_generation`) или из конверта любого события прогона
  (`ev.execution_generation`; `event_stream.execution` штампует его на каждый кадр).
  Без него — 4001 invalid_params → в клиенте это выглядело как «прогон уже не принимает
  уточнения».
- **Кадры инструментов**: `tool.start` несёт `name` + `context` (готовое превью
  аргументов, до 80 симв.), а НЕ `preview`; `tool.complete` несёт `is_error`, `result`,
  а не `error`. Клиент маппит context→preview, is_error→tool.failed/completed.
- Полезные поля конверта события: `type`, `session_id`, `seq`, `replay_epoch`,
  `execution_generation` (у прогона), `payload`.

## История: страницы считаются по видимым пузырям (16.12, ver 58)

- `/api/sessions/{id}/messages?order=latest&limit=60` режет по СТРОКАМ таблицы, а в ленту
  рисуются только `user`/`assistant` с текстом: в длинном чате 60 строк = 7–20 пузырей
  (остальное — 138 assistant-шагов и 128 tool-результатов на 10 вопросов). Клиент теперь
  в цикле добирает старые страницы (offset = histMsgs.length), пока не наберёт
  `HIST_VISIBLE=30` видимых пузырей или история не кончится (лимит 8 шагов).
- Тот же цикл — в `loadOlder()`; у верха ленты (scrollTop<140) он вызывается сам
  (автодогрузка, пауза 600 мс), кнопка «Показать раньше» осталась для явного тычка.
- Проверка на живом длинном чате: API отдал 276 строк (10 user, 138 assistant, 128 tool)
  → 20 пузырей, `has_more:false`; после этого кнопки нет. Раньше показывало 7–8.
- `sessions.message_count` в списке (238) не равен числу строк в /messages (276) и не
  равен числу пузырей — не путать при разборе жалоб «в списке N, а в чате M».
