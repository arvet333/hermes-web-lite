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

## История: окно по видимым пузырям, без кнопки (16.12, ver 60)

- `/api/sessions/{id}/messages?order=latest&limit=N` режет по СТРОКАМ таблицы, а в ленту
  рисуются только `user`/`assistant` с текстом. В рабочем чате 60 строк = 7–8 пузырей
  (на 276 строк: 10 user, 138 assistant, 128 tool → 20 пузырей).
- Открытие чата: ОДИН запрос `HIST_OPEN=100` строк (≈0.85 с в jsdom против 0.75–0.9 с на
  старых 60 строках; 13 пузырей вместо 8; цикл из 5 запросов давал 1.5–1.7 с — отказались).
  `has_more` берём из `pagination`.
- Если в ответе > `HIST_RENDER=60` видимых пузырей (болтливый чат без тул-колов) — старые
  строки отрезаем, `more=true`; смещение следующей загрузки = `histMsgs.length` (срез с
  самого нового края, поэтому не ломается).
- Кнопки «Показать раньше» больше нет. Старое грузится автодогрузкой: `scrollTop < 140`
  (пауза 600 мс, чтобы перерисовка не зациклила) → `loadOlder()`: страницы по `HIST_PAGE=60`
  строк, пока не наберётся ~`HIST_VISIBLE=30` видимых пузырей (≤8 итераций). Плюс после
  рендера: если `clientHeight>0` и лента не выше экрана, а `histMore` — добрать сразу
  (в jsdom clientHeight=0, поэтому тесты этот путь не трогают).
- `sessions.message_count` в списке (238) ≠ числу строк в /messages (276) ≠ числу пузырей (20).
- **Обязательно `include_compacted=1`** в запросах `/messages`: по умолчанию API отдаёт
  только ACTIVE-строки (после автосжатия 276), архив сжатого — отдельный вид. Без параметра
  «листаю вверх — дальше пусто» (одна пачка и стоп). С ним — display-вид: живые + архивные
  (у этой сессии 989 строк → 87 пузырей; догрузка прошла 100 → 580 → 760 → 989).

## Список сессий по сокету (ver 61, 16.12)

- `session.list {scope:"stored", limit:60, picker:false}` — все сессии из базы (как
  `/api/sessions?limit=120`), поля: id, title, source, started_at, message_count, model,
  running, last_active_at. Порядок — LAST_ACTIVE (last_user_at в WS-ответе нет; клиент
  сортирует по last_active + локальный localUserTs для своих отправок).
- `session.list {limit:200}` (scope=live) — кто реально «в работе»: `running` только live-скоуп
  честный (в stored-строке running бывает false у идущего прогона!). `S.busy` теперь из этого.
- Замеры (968 МБ, наши 2000+ сессий): stored limit 200 ≈ 4.0–4.3 с, limit 120 ≈ 2.2 с,
  limit 60 ≈ 1.3–1.4 с (picker:true/даже без preview почти то же). Поэтому limit=60 и
  троттл `sessions.changed` → перезапрос не чаще раза в 4 с (floor события на гейтвее 2 с).
- `sessions.changed` (payload: profiles/changes[{profile,seq,session_ids,deleted_ids}]) больше
  не игнорируется: 350 мс дебаунс + троттл 4 с → loadSessionList().
- Опрос `GET /live` (1.5 с) и `/sessions` (4 с) в WS-режиме выключен совсем; остался для
  `?api=1` и как откат, если сокет умер (WST.off → startLegacyPolls()).
- `newSession()` сразу вставляет строку «Новый чат» в lastRows и перерисовывает список —
  раньше строка появлялась через 3–5 с (ждали опрос + кеш serve.py).
- Из «чужого» хода: `sessions.changed` → список обновлён → у открытой сессии running
  сменился true→false (и это не наш прогон) → silent-перечитка чата (замена busy→idle
  из старого syncLive).

- ⚠️ `picker:true` обязателен: без него в stored-строках НЕТ `last_active_at` (и preview/
  last_reply). С `picker:false` сортировка уходила на `started_at`, и открытая сессия
  (started 5 дек) выпадала из топ-60 — «пропала из списка». Разница по времени ~0.1 с.

## Проекты в клиенте (ver 63, 16.12)

- Кнопка «Проекты» в подвале списка → экран проектов → сессии проекта + «＋ Чат в проекте»;
  в общем списке у привязанных сессий во второй строке метка `#имя` (только справочная, не кнопка).
  Внутри проекта метка не дублируется; заголовок шторки показывает «Сессии» / «Проекты» / `#проект`,
  назад — стрелкой (`#btn-back`).
- Данные — из `serve.py` (ядро не патчим): `GET /projects` →
  `{projects:[{id,slug,name,color,icon,primary_path,folders,count}], membership:{sid:pid}}`;
  `GET /projects/sessions?project=p_…` → `{project, sessions:[строки в форме session.list]}`.
  Оба только для локальной сети (как `/sessions`), читают `projects.db` и `state.db` (mode=ro);
  замер: ~0.08–0.11 с.
- Членство считается в `serve.py` по правилам десктопа: `project_id='p_…'` — явно, `''` —
  отцеплена (тег не рисуем), `NULL` — по папке (`cwd` внутри `project_folders`/`primary_path`,
  самое длинное совпадение). `session.list` (WS) и `/api/sessions` (REST) `project_id` НЕ отдают,
  поэтому `loadProjects()` зовётся вместе с обновлением списка, а подпись списка включает проект —
  назначили сессии проект в десктопе, тег появится сам.
- Создание чата в проекте: `session.create {source:'gui', client:…, project_id, cwd=primary_path}`
  (`wsApi` берёт `project_id`/`cwd` из тела POST `/api/sessions`; гейтвей пишет project_id в строку
  и ставит рабочую папку). В REST-откате (`?api=1`) поля игнорируются — чат создаётся обычным.
- `/projects/sessions` читает все строки sessions из state.db, поэтому в проекте видны и старые
  сессии за пределами топ-60 общего списка. Общий список при этом по-прежнему тянется в
  `loadSessionList()` в любом виде (на нём `S.busy`/«в работе»), рендер ветвится по
  `listView` (`all|projects|project`).
- Тест 18 в `tests/run.mjs`; живая read-only проверка (jsdom, `?api=1`): 60 строк, 7 с меткой
  `#hermes-lite`, экран проектов «hermes-lite · 7 чатов», проект — 7 сессий без меток.
- (ver 64) Метка `.ptag` выровнена по центру второй строки: `.srow .meta .d` теперь flex
  (`align-items:center;gap:4px`), текст в `.dt` с обрезкой, пилюля `flex:0 0 auto`, без
  `margin-left`/baseline-сдвигов.
- (ver 65) Правка проекта из веба: карандаш `.pedit` в строке проекта → экран `listView="edit"`
  (заголовок «Проект», назад/«Отмена» возвращают к проектам без запроса): поле имени `#pe-name`,
  8 свотчей `PROJ_PALETTE` + «авто» (`data-color=""` = очистить цвет), «Сохранить» шлёт
  `projects.update {id, name, color}` по WS (пустой color → сервер пишет NULL = авто), затем
  `S.listSig=""` + `loadProjects()` + возврат к проектам. Без сокета (`?api=1`/WST.off) — тост
  «доступно только через сокет». В `loadSessionList` вид `edit` ничего не перерисовывает (форма
  не затирается). Тест 19.
- (ver 66) Метка-пилюля показывает имя проекта как есть: без `#` и без замены пробелов на `-`
  («Веб клиент»). Заголовок открытого проекта в шторке — тоже просто имя (без `#`).

## Чужой ход в открытом чате — живой стрим (ver 67, 16.12)

- Раньше: подписка `session.resume` делалась только при своей отправке (`wsSub` в
  `prompt.submit`), события без локального run отбрасывались. Ход с другого устройства
  (телефон/планшет/Telegram) был виден только по списку: «печатает» с задержкой
  (session.list ≤4 с + ~1.3 с), чипы/текст — разом после конца (busy→idle → silent reload).
- Теперь: `loadSessionNow` подписывается на открытый чат (`wsSub(id)`, идемпотентно;
  после реконнекта `wsOnReady` переподписывает; старые api_* → 4001, тихо игнорим).
- `wsOnEvent`: если события хода пришли для открытого чата без своего ctx и в конверте есть
  `admission_id` (message.start/message.delta/tool.start/tool.complete/message.complete/
  message.interim/agent.step/status.update) → `wsForeignRun`: `mkRun(sid, admission_id)` +
  свой ctx (тот же, что в send()) + `streamUntilDone`. Т.е. тот же конвейер кадров
  (`frame()` → `sseFromRun` → `streamEvents`), только без POST /v1/runs.
- По контракту конверт события несёт `admission_id` и `execution_generation` (проверено
  вживую: tool.start/tool.complete/agent.step с ad=…, gen=47 при подписке на телеграмный ход).
- Финал: message.complete → runFinish → streamUntilDone выходит → снимаем ctx, ставим
  S.finishedAt/markDone/markSeen, через ~1.2 с принудительный silent-перечет истории
  (`histSig[sid]=null`) — подтягивает сообщение с другого устройства и полный ход.
- Stop/steer/approval работают и для чужого ctx: runId = admission_id, wsSidOfRun находит sid
  через WST.runs.
- Побочно: `applyBusyFromList` при busy→idle теперь зовёт `clearBusyMark()` (как старый
  syncLive), иначе точки-заглушка могли зависнуть.
- Тест 20 (фейковый гейтвей): session.resume на открытый чат, bubble без POST, чип и текст
  на лету, ✓ по tool.complete, снятие ctx, перечитка истории (сообщение «с телефона»),
  старая история не задваивается. Живая проверка: подписка на свою же сессию из jsdom —
  subs=1, runCtx=true, чип «sleep 10» с превью появился на лету, REST /v1/runs не вызывался.

## Список = stored ∪ live (ver 68, 16.12) — «сессии мигают и пропадают»

- Гейтвей делит сессии на два фида `session.list`: **stored** — строки из базы, которые
  сейчас никто не смотрит (закрытые/без зрителей; `_closed_local_session` в
  `gateway/session_listing.py`), и **live** (scope по умолчанию) — смонтированные в
  authority.sessions, которые прямо сейчас открыты у кого-то (у них `closed_idle_unviewed`
  = False). Переход «открыли/закрыли чат в другом клиенте» перекидывает сессию из одного
  фида в другой → при чтении только stored строка то исчезала, то возвращалась
  (воспроизведено: 6 одинаковых вызовов подряд — 2 без local-1e45, 4 с ним).
- Фикс: `wsSessionsList` берёт ОБА фида (`stored limit 60 picker:true` +
  `live limit 200 picker:true`) и склеивает по id; `running` — из live-строки;
  НОВЫЕ live-строки добавляем, кроме `source: api_server` (stored-фид их не показывает —
  у них свой restore). Оба запроса с `picker:true` (live с picker тоже отдаёт
  `last_active_at`; без picker — нет). live обычно 3–10 строк, дёшево.
- Тест 17: `srv.liveOnly` — фейковый stored-фид не отдаёт a4, live отдаёт; список обязан
  её показать и поставить по last_active_at. 108 ok, 0 fail.

## История: сервисные уведомления и «на ходу» (ver 69–70, 16.12)

- Гейтвей персистит сервисные ходы (фоновый процесс/делегация) как role=user с
  `display_kind`: `internal_notification` (и `process_complete` / `async_delegation_complete`,
  см. `agent/turn_empty_response.py::_MACHINERY_DISPLAY_KINDS`). В ленту они попадать не
  должны: `machineryRow(m)` (MACHINERY_KINDS) → `visibleRow()` false и фильтр в
  `renderHistory`; в WS сервисный ход не подхватывается: в `wsForeignAdopt` при
  `message.start` с machinery display_kind admission_id кладётся в `WST.svcAdm` и все
  события этого хода глушатся (display_kind есть только у message.start).
- Сообщения «на ходу» (steer) в базе: `display_kind: "steer"` + обёртка
  `[OUT-OF-BAND USER MESSAGE — …] … [/OUT-OF-BAND USER MESSAGE]` (cleanText срезает).
  `renderHistory` теперь ставит класс `steer` (CSS `.msg.user.steer::before` — «на ходу»)
  по display_kind=steer или префиксу обёртки — до этого метка была только у живого
  steer() и пропадала после перечитки истории.
- Порядок: steer-строка лежит в базе по времени отправки (посреди хода, между tool-строками),
  поэтому после reload встаёт не в низ, как в живом виде, а на своё место — с меткой это ок.
- «Пропала кнопка стоп» (до ver 67): если ход начат из Telegram, а клиент старый — ctx не
  было, send() шёл новым POST /v1/runs → гейтвей превращал в OOB-уточнение, а локальный
  прогон «завершался» → S.runs пуст → стоп исчезал. С ver 67 чужой ctx есть, send() идёт
  `session.steer`, ctx жив → стоп на месте (тест 21).
- Тест 21 (всё вместе): фильтр internal_notification, метка steer, steer в чужом ходе с
  execution_generation и живым ctx/«стоп», сервисный WS-ход не рисуется. Итог 123 ok, 0 fail.

## Список сессий по-официальному (ver 71, 16.12) — REST-строки + дельта + active_list

Разбор официального клиента (apps/desktop, в браузере тот же фронт; `web/` — дашборд):
- строки списка — REST (`/api/profiles/sessions/sidebar` на 9120; внутри тот же листинг с
  `min_messages=1`, `exclude_sources`; в gateway api_server 8642 — `/api/sessions`);
- обновления — `sessions.changed` → точечный патч изменившихся id (`getSession` = GET /api/sessions/{id}),
  удаление `deleted_ids`; полная перечитка не чаще 10 с (`SESSIONS_LIST_TICK_GAP_MS = 10_000`);
- «в работе» — WS `session.active_list` (статусы working/waiting/starting/idle из памяти;
  BACKSTOP 30 с при событиях, POLL 1.5 с без событий), на каждое событие;
- зелёная точка «готово» — на любом busy→idle (сохранённый маркер + «водяной знак» seen);

Наш клиент (ver 71):
- `fetchSessions` в WS-режиме: REST `GET /api/sessions?limit=200` (~0.6–0.9 с; 200 строк → после
  фильтров ровно 60 видимых: у WS session.list не было min_messages → 37 из 60). Кеш fullRows
  (10 с), `buildListViewRows` (фильтры: HIDDEN_SOURCES, !archived, !hidden, message_count>0,
  sort rowSortCmp, slice 60), `drawListView` (all/projects/project/edit).
- `wsOnSessionsChanged(payload)`: разбирает changes[].session_ids/deleted_ids; пустой payload
  или full_refresh/tree_changed → полная перечитка (wsFullSoon, ≥ WS_FULL_GAP_MS=10 с);
  иначе wsDeltaSoon → `wsApplyDelta`: GET /api/sessions/{id} + /messages?limit=1 (в одиночном
  GET нет last_active — берём timestamp последнего сообщения; нет → старый last_active) → патч
  строки в fullRows; 404/403/410/archived/hidden → удалить. Нет fullRows → полная перечитка.
- `wsActiveSync`: rpc `session.active_list` {current_session_id} → applyBusySet (busy = status ≠ idle;
  свой только что законченный (finishedAt < BUSY_SUPPRESS_MS) не считается). Бэкап 30 с при visible.
- `applyBusySet`: busy→idle для ЛЮБОЙ сессии (кроме своих ctx) → если этот чат на экране
  (chatOnScreen: visible && drawer не open) markSeen, иначе markDone → зелёная точка «готово»
  (раньше метка ставилась только для прогонов со своим ctx → «через раз»). markDone/markSeen
  зовут refreshDots() сразу. `finishMark(sid, watched)` — финал своего/чужого ctx: снять busy
  из S.busy/busyPrev + метка (иначе точка оставалась жёлтой, пока active_list не догонит).
- В live-проверке: fullRows=200 → lastRows=60 → 60 строк в DOM; на sessions.changed уходят
  только GET /api/sessions/{id} + /messages?limit=1 (не полный список); busy=[наша сессия], dot run.
- Тест 17 переписан: REST limit=200, нет rpc session.list, дельта по session_ids, deleted_ids,
  active_list → S.busy → жёлтая точка, busy→idle: открытый чат → нет точки, фоновый a2 → dot done;
  новый чат сразу в списке. Итог 129 ok, 0 fail.

## Чат: части сообщений и живой пузырь (ver 72, 16.12) — разбор официального чата

Официальный чат (apps/desktop):
- hydration.ts: каждая строка → ChatMessage с `parts`: reasoning, commentary-текст, reply-текст,
  tool-call части (чипы) ИЗ ЭТОГО сообщения; tool-only ассистентские строки копятся в
  `pendingToolParts` и прилипают к следующему ответу с текстом (или отдельным пузырём);
  role=tool строки только дают результат/статус (ok/err) чипам и args; content у них шлётся
  лишь для write_file/patch/clarify; row с display_kind=hidden не рисуется.
- Живой ход: session.resume отдаёт `inflight` + поток с `turn_id`/`segment`/`offset`;
  клиент склеивает персистированную часть и стрим по этой идентичности; на реконнекте —
  session.events.since(last_seen), busy — session.active_list; после финала — сверка с историей.
- steer: display_kind=steer, `steer_display_text` срезает обёртку; internal_notification
  у нас скрыт полностью (как просил пользователь), process_complete у официала — серый
  системный ряд «background process finished».

Наши правки (ver 72):
- renderHistory: чипы per-message. pending (assistant без текста с tool_calls → чипы в pending);
  следующий assistant с текстом получает bubble [tools(pending+own)][md]; user / конец
  истории → flushPending (отдельный пузырь с чипами). Убраны turnChips/chipsAnchor.
  Причина: раньше все чипы хода висели на последнем assistant ДО следующего user → «Служебное»
  (ответ на скрытое уведомление, после финала) забирало все чипы; а если последним был user,
  чаты прошедшего хода пропадали (chipsAnchor = -1).
- wsSyncCtxChips(ctx, msgs): чипы, записанные в базу ПОСЛЕ подхвата (ts >= startedAt/1000-1,
  их renderHistory прячет из истории), досыпаются в живой пузырь по tool_call id (dup по
  ctx.toolIds не будет; ok обновляется, пока не был известен). Зовётся из loadSessionNow
  (после тихой перечитки), wsOnReady (ctx активен → silent load), visibilitychange (вернулись —
  silent load). Чипы в кадрах: frame(tool.started/completed, {toolId: p.tool_id||p.tool_call_id});
  streamEvents хранит id в ctx.tools, tick/err ставит по индексу своего чипа.
- applyBusySet: busy→idle при активном ctx → prompt.receipt; terminal → runFinish (не зависаем,
  если message.complete пропустили в фоне).
- Тест 1 обновлён (чипы у двух ответов: c1 у «делаю», c2 у «второй ответ»); тест 22: история
  «Готово» (2 чипа) / «Служебное» без чипов + порядок; чужой ход: живой пузырь k4, тихая
  перечитка досыпает k3 в живой пузырь (pip list), финал снимает пузырь. Итого 140 ok, 0 fail.
  Живой рендер: пузырь ответа с 16 чипами, «Служебное (live71.mjs)» — отдельный без чипов,
  текущий ход — agent с 18 чипами.

## Живые части пузыря + слияние с историей + «печатает» (ver 73–76, 16.12)

- streamEvents больше не копит весь текст в один блок и чипы в один .tools сверху:
  ctx.parts = [{t:"text", text, el, done, ts} | {t:"tool", id, name, pv, ok, el, ts}]
  в хронологическом порядке DOM (текст → чипы → текст…). message.delta (text=null —
  граница сегмента) / message.interim (already_streamed → просто закрыть часть; иначе
  дописать текст) / tool.start (закрыть текст, создать чип в текущем .tools) /
  tool.complete (✓/✗ по toolId через part.el) / terminal (output в последнюю открытую
  текстовую часть; runEnded=true).
- renderHistory — как hydration.ts: pendingToolParts (tool-only ассистентские строки) +
  foldContinuing: если активный пузырь хода имеет чипы или у строки свои tool_calls —
  строки складываются в ТОТ ЖЕ пузырь частями [чипы прошлых шагов][текст][свои чипы];
  user и machinery-строка (скрытое уведомление) — граница хода. Один ход = один пузырь
  в истории, как в живом виде (тест 1: 4 пузыря, части txt,tools,txt).
- wsSyncCtxChips → слияние частей при тихой перечитке (открыли/вернулись/реконнект):
  персистентные строки текущего хода (ts >= startedAt-1) → parts (текст + чипы по
  tool_call id); живые части дедуплицируются с ними (tool по id, текст по равенству/
  префиксу), остальное сортируется по ts и пузырь перерисовывается частями. Раньше
  досыпались только чипы; текст-комментарии терялись до финала.
- liveDropPlaceholders: первые пустые div-заглушки (tools/text/typing старой раскладки)
  убираются при создании первой части, иначе перед частями висели два пустых div.
- liveSetTyping(ctx, on): точки «печатает» видны, пока прогон активен и НЕ идёт поток
  текста (думает/работает инструмент), скрываются на дельте. Раньше точки снимались на
  первой дельте и не возвращались — в открытом чате шла работа (чипы есть), а «печатает»
  не было; появлялись только после reselect (wsSync возвращал typing-узел). После финала
  runEnded=true → точек нет.
- Тест 23: live части txt→tools→txt, чип ✓ между, тихая перечитка сливает без дублей,
  «печатает» есть между шагами и скрыт во время текста. Итого 153 ok, 0 fail.

## ver 77: дубль ответа в лайве + превью чипов как в телеграме (16.12)

- Дубль: terminal-обработчик (run.completed) сначала закрывал открытую текстовую часть
  (liveCloseText), а потом ВСЕГДА создавал новую часть с output — при стриме всего ответа
  дельтами один и тот же текст оказывался в двух частях (виден дубль до перечитки).
  Теперь: если открытая часть совпадает с output по нормализованному тексту (равенство
  или префикс) — заменяем текст в ней и закрываем; новая часть — только если открытая
  часть это отдельный комментарий.
- Превью чипов: в истории строилось из сырых args (a.command) — в этом проекте все
  команды начинаются с «cd /root/hermes-lite && …» и выглядят одинаково. gateway в
  tool.start.context и телеграме отдаёт краткую суть (agent/display.py
  summarize_shell_command / build_tool_preview): срезает cd/export-обёртки, хвосты
  пайпа head/tail/wc/sort/uniq, редиректы, «+ N команд(ы)». Портировал это в клиент:
  summarizeShellCommand + localToolPreview (terminal/execute_code — команда, иначе
  path/pattern/query/url/…). История (chipsFromHistory) и live-фолбэк без context
  (tool.start + args) используют одно правило → одинаковое превью до и после перечитки.
- Тест 24: «node tests/run.mjs» / «git add -A + 1 команда» / нет «cd /root»; live без
  context → «pytest -q»; ответ дельтами + run.completed с тем же текстом → один раз,
  одна текстовая часть. Итого 159 ok, 0 fail.

## ver 78: стабильность лайва как у официального (16.12)

Проблема «то не показывает процесс, то моргает» (замерено на живой сессии: подцепили реальные
WS-события + jsdom-страницу, пока агент работал):
- A. Живой пузырь заводился только первым событием FOREIGN_EVENTS; пока инструмент молча
  работал (тесты/сборка), а чат открыли/вернули — процесса не было; первое событие «моргало»
  пузырём. Теперь wsSub сохраняет результат session.resume (WST.resumeInfo: running +
  pending[].admission_id); wsPendingAdmission/wsResumeAdopt — при открытии чата (loadSessionNow
  ДО renderHistory) и в wsOnReady сразу заводят wsForeignRun по pending admission, без событий.
- B. Один пузырь на ход: граница хода — последнее обычное user-сообщение (не steer/не
  machinery); liveSetTurnAfter(ctx, msgs) ставит ctx.turnAfterId; liveIsTurnRow/liveHidesRow:
  ассистентские строки после границы скрыты из истории (renderHistory) и сливаются в живой
  пузырь частями (wsSyncCtxChips берёт их по id>turnAfterId, а не по ts>=startedAt-1;
  раньше ранние шаги хода висели отдельными пузырями истории + дублировались в живом).
  Защита: если история заканчивается готовым ответом ассистента без tool_calls — граница
  ПОСЛЕ последней строки (иначе прошлый ответ затягивало в живой пузырь).
  wsForeignRun при подхвате на открытом чате: liveSetTurnAfter + wsSync + histSig=null +
  тихая перечитка (60 мс / 300 мс если истории ещё нет).
- C. Кэш ленты по сессиям histCache (последние 4): при не-тихом переключении loadSessionNow
  сразу рисует сохранённые msgs (histSig/logOwner выставляются) и возвращает живой пузырь
  (ctx.userEl/agentEl) ДО запроса REST; свежий ответ либо совпадает по sig (не трогаем DOM),
  либо перерисовывает один раз и wsSync переприкрепляет части. wsSyncCtxChips пропускает
  перерисовку, если сигнатура merged-частей совпала (не сбрасывает стримящийся узел);
  открытая текстовая часть, длиннее/равна персистентной, остаётся живой (продолжение дельт).
- Гонка переключения: ответ истории/меты, пришедший после ухода в другой чат (S.sessionId
  !== id), не рисуется поверх чужой ленты (раньше тихая перечитка могла моргнуть чужим
  пузырём; фикс в loadSessionNow).
- Тесты 25 (resume-подхват без событий; пузырь частями [txt,tools,txt,tools,typing]; дельта
  в тот же пузырь), 26 (кэш ленты и живой пузырь при возврате сразу, до ответа сети с
  задержкой /messages; без дублей). Тесты 20/22 обновлены под новое поведение. 176 ok, 0 fail.
- Живой замер (switchprobe): boot → runs:[sid] сразу, live-пузырь с чипами и «печатает»;
  возврат в идущий чат → +100 мс уже контент + живой пузырь (было 100–300 мс пустоты).

## ver 79: чипы в истории — только у последнего хода (возврат задумки «не засорять историю»)

- renderHistory: сворачивание хода (foldContinuing) и pending-шаги опираются на ВСЕ шаги
  (chipsAll), а рисуются чипы только для строк после последнего обычного user-сообщения
  (turnAfterIdOf(shownMsgs)): chipsById = chipsAll, отфильтрованный по id > границы.
  Старый ход без чипов всё равно сворачивается в один пузырь текстовыми частями
  (flushPending передаёт show-флаг; скрытые pending-чипы не создают пузырь).
- Живой ход (ctx.parts/wsSyncCtxChips) не тронут — все шаги видны в живом пузыре; у только
  что законченного хода он последний → чипы в истории есть; если после ответа пришло новое
  user-сообщение без ответа — чипов в истории нет (как в старой версии).
- Тесты: 1 (старый ход без чипов txt+txt, последний ход с чипами txt→tools→txt), 22
  (у последнего завершённого хода чипы k1,k2 у «Готово», «Служебное» без чипов); 177 ok.

## ver 80: без моргания на возврате из фона и клике по текущей сессии; «печатает» в цепочке инструментов

- histSigFor(id, msgs) для «не перерисовывать зря»: подпись считается только по тому, что
  реально рисует renderHistory (user/assistant, не machinery, не строки идущего хода — их
  рисует живой пузырь; tool-строки не считаются). Раньше sigOf брал все histMsgs: каждый
  новый tool-ряд/шаг идущего хода менял подпись → полная перерисовка ленты (моргание) на
  тихой перечитке/возврате из фона. Теперь при неизменной видимой истории DOM не трогается
  вовсе (проверено тестом 27: узел истории тот же).
- Клик по текущей сессии в списке: если s.id === S.sessionId — просто закрываем список
  (тихий loadSession только если прогона нет; sig-skip не даёт перерисовать); не дёргаем
  /messages и не мигаем лентой.
- «Печатает» в цепочке инструментов без текста: liveCloseText теперь ВСЕГДА возвращает
  точки (даже если открытой текстовой части не было — раньше ранний return в цепочке
  tool→tool оставлял точки скрытыми до первого текста); tool.completed тоже зовёт
  liveSetTyping(true). Тест 28: tool.start (без текста) → точки есть, второй tool подряд —
  точки есть, delta — скрыты, финал — нет точек.
- Тесты 27, 28; 188 ok, 0 fail.

## ver 81–82: дубль пузыря после финала (история + запоздалый resume/реплей)

- Симптом: ответ (с чипами) виден двумя одинаковыми пузырями; перезагрузка страницы — один.
- Причина 1: liveSetTurnAfter при msgs, заканчивающихся финальным assistant-текстом без
  tool_calls, ставил ctx.turnAfterId = last.id — даже когда граница хода уже была
  установлена по user. Финальный ответ идущего хода успевает записаться в базу до
  message.complete: граница сдвигалась ЗА него → renderHistory переставал скрывать ход и
  рисовал его отдельным пузырём истории, а живой пузырь оставался рядом — дубль до
  перезагрузки. Фикс: guard ставит границу после последней строки только если
  ctx.turnAfterId ещё не установлен (граница по user — стабильна на весь ctx).
- Причина 2: запоздалый session.resume (running:true, pending[старого admission]) или
  реплей события завершённого admission после финала заново создавали живой пузырь
  (пустой, с точками) поверх уже отрисованной истории — второй пузырь в DOM. Фикс:
  WST.doneAdm (Set, до 300) — markDoneAdm(runId) в wsForeignFinish; wsResumeAdopt и
  wsForeignAdopt не подхватывают завершённые admission. Плюс wsSub(sid, force): при
  осознанном открытии/переключении resume перечитывается (кэш running/pending не
  устаревает; тихие перечитки берут кэш).
- Причина 3: финальный out мог уже прийти в живой пузырь из wsSync (записанный шаг);
  terminal-обработчик добавлял ещё одну текстовую часть с тем же текстом. Фикс: если
  последняя текстовая часть равна out — перекрасить её, новую не создавать.
- Тест 29: финал в базе до message.complete + тихая перечитка → один пузырь и один текст;
  после финала и перечитки (фейковый resume продолжает врать running) — один пузырь
  (doneAdm не даёт завести пустой живой). 194 ok, 0 fail.

## ver 94: сортировка списка сессий по времени последнего USER-сообщения (/user-times)

- Проблема: rowSortCmp уже предпочитал last_user_at, но REST /api/sessions его не отдаёт
  (wsRow.last_user_at=0 всегда), localUserTs знает только ЭТО устройство; фактически сортировка
  шла по last_active = посл. сообщению ЛЮБОЙ роли → строки переставлялись, пока агент
  работает/пишет tool-строки, и сообщение с другого устройства (Telegram) до первого ответа
  не поднимало сессию. У официального сортировка — тоже по последней активности (включая
  ответы ассистента), не по user.
- serve.py: GET /user-times → {"times": {sid: ts последнего обычного user-сообщения}} для
  топ-300 сессий по активности (+ доп. ids). role='user' AND display_kind NOT IN
  ('steer','internal_notification'). Кэш в памяти (_UT) + инкрементальный догон по watermark
  id>wm: один раз бэкфилл точечными запросами по индексу (session_id,id) (~2 с на 300 сессий
  после рестарта), дальше один запрос «что нового после wm» на вызов + TTL 0.5 с. Замер:
  первый ответ 2.25 с, тёплые 28–29 мс. /projects/sessions тоже отдаёт last_user_at.
- client: UT Map + refreshUserTimes() (GET /user-times); loadSessionList берёт
  Promise.all([loadProjects(), refreshUserTimes()]) ДО сортировки; buildListViewRows и
  renderProjectRows накладывают UT на строки (REST-поле 0); wsOnSessionsChanged → utSoon()
  (250 мс, обновляет UT и перерисовывает список, если порядок изменился); sig drawListView и
  loadProjectSessions включают last_user_at (иначе перестановка не отрисуется).
- Итог: строка поднимается, когда написал ТЫ (с любого устройства/Telegram), и не дёргается
  от работы ассистента/инструментов. Первое открытие на устройстве по-прежнему
  lastActiveSession() (самая свежая веб-сессия по активности — см. ver 78).
- Тест 31: sort по /user-times (last_active больше у другой — всё равно u2 сверху), рост
  last_active (активность агента) порядок не меняет, новое user-время u1 поднимает u1.
  211 ok, 0 fail.

## ver 95–96: переключение без моргания, скролл колесом на Mac, ровный отступ стрима, черновики по сессиям

1. Моргание при переходе в сессию:
   - ВАЖНО (ver 97): анимации возвращены — `.msg{animation:pop}` и log.animate на свежем
     рендере намеренные (владелец их настраивал). Никаких `.msg.nopop` и отключения animate
     не делать; попытка ver 95–96 так «лечить» моргание отменена.
   - Реальные причины моргания при переходе: (а) двойной рендер — cached из кэша, потом
     fresh после REST (лечится merge кэша со свежей страницей + сравнением подписи: один
     рендер, тест 32); (б) устаревший кэш после работы в другом чате — лечится фоновой
     догрузкой кэша prefetchHistCache (ver 98, тест 34).
   - Возврат в кэшированный чат: histMsgs из кэша СЛИВАЕТСЯ со свежей страницей
     (keepOld/mergeMsgs), а не заменяется: догруженные старые страницы не теряются, подпись
     не меняется, второй перерисовки нет (тест 32: ровно 1 рендер на возврат).
   - histCache 4 → 10 сессий.
2. Mac-скролл: колесо/трекпад не шлёт pointerdown, поэтому на каждой дельте follow()
   возвращал к низу (прилипало и дёргалось). Добавлен `wheel`-слушатель на #log: touching=true
   на время прокрутки (гаснет через 240 мс → S.stick = nearBottom()); wheel вверх (deltaY<0)
   сразу S.stick=false. follow() молчит, пока крутится колесо (тест 33).
3. Отступ чипы→текст в стриме больше, чем после финала: LLM отдаёт текст с ведущими/хвостовыми
   пустыми строками; в стриме `div.streaming{white-space:pre-wrap}` рисовал их (лишний зазор),
   markdown на финише их срезает → пузырь подпрыгивал вверх. paintText(..., final=false)
   теперь срезает ведущие/хвостовые пробельно-пустые (`replace(/^\s+/,'').replace(/\s+$/,'')`),
   как markdown на финише; закрытая часть и финал через md — как раньше (тест 33).
4. Черновики по сессиям: `drafts` Map + localStorage `hl_drafts`; saveDraft/restoreDraft/
   persistDrafts; input-событие → draftSoon (300 мс); loadSessionNow при смене sid сохраняет
   черновик уходящей сессии и восстанавливает черновик целевой (в новой пустое поле);
   newSession сохраняет старый черновик и очищает поле; clearInput() удаляет черновик
   (send/steer); boot() восстанавливает черновик открываемой сессии. Тест 32.
   Итого 221 ok, 0 fail.

## ver 97–98: анимации возвращены; фоновое обновление кэша чатов

- ver 97: убраны `.msg.nopop` и отключение animate в loadSessionNow — CSS pop-анимация
  пузырей и фейд ленты на свежем рендере работают как раньше (владелец: анимации намеренные
  и настроенные; моргание не от них). Остальные фиксы ver 95–96 (merge кэша, histCache 10,
  wheel-скролл, trim стрима, черновики) сохранены. Тест 32 проверяет, что pop-анимация и
  отсутствие .msg.nopop на месте.
- ver 98: prefetchHistCache(id) — если чат не открыт, но его кэш есть в histCache и пришло
  sessions.changed для него (или в applyBusySet сессия перешла busy→idle = зелёная точка),
  через 120 мс (дебаунс на id) в фоне тянется /api/sessions/{id}/messages?limit=...&order=latest
  и результат mergeMsgs вливается в кэш (histCache), без рендера/побочек для открытого чата.
  Теперь клик по чату с зелёной точкой сразу рисует свежую ленту из кэша; свежий REST-ответ
  сливается (merge) с тем же результатом, подпись совпадает → второй перерисовки/моргания
  нет (тест 34: старое в кэше → sessions.changed → фоновая догрузка → клик: «новое в B» уже
  на экране, ровно один рендер). 225 ok, 0 fail.

## ver 99: почему чат «моргал» через ~секунду после открытия (повторная загрузка того же чата)

- Симптом: клик по сессии из списка — лента красиво появляется (pop), через ~1 с
  моргает/перерисовывается, хотя на экране ничего не изменилось.
- Причина: пока открывался чат, приходил фоновый silent-refresh того же id
  (applyBusySet «в работе→готово»: prev.has(cur) && !busy.has(cur) → loadSession(cur,{silent}),
  либо другой триггер). loadSession-обёртка видит loadPending.has(id) → ставит loadAgain;
  после завершения первого открытия .finally вызывает loadSession(id) БЕЗ opts = снова
  non-silent. А loadSessionNow non-silent всегда делал log.replaceChildren() + cached-render —
  второе «открытие» того же уже показанного чата = снятие bulk → pop у всех пузырей = моргание.
- Фикс: `wasCurrent = (S.sessionId===id && logOwner===id)`, `hardOpen = !silent && !wasCurrent`.
  Сметание ленты, кэш-рендер, clearAttach, pbar, animate и «очистка при ошибке» — только при
  hardOpen. Повторный loadSession уже открытого чата = тихое обновление: fetch, merge, если
  histSigFor не изменилась — ни одного рендера; DOM не трогается (тест 35: два loadSession
  подряд, один рендер, тот же DOM-узел).
- Ещё убраны принудительные перерисовки «на всякий случай»:
  • attachRun (терминальный прогон): сброс histSig/logOwner + silent load только если
    ленты нет/она от другого чата/пустая (`!log.children.length`), иначе просто silent-load
    (подпись решает). Тест 3 (ленту очистили снаружи) проходит по log.children.
  • wsForeignFinish: убран histSig[sid]=null перед отложенным silent-load (1.2 с) — если
    в истории добавился финальный ответ, подпись изменится сама; если нет — не мигаем.
  • loadOlder: histSig[sid] = histSigFor(sid, histMsgs) (был общий sigOf по всем строкам,
    не совпадал с histSigFor и давал лишний рендер после догрузки старых страниц).
- 228 ok, 0 fail.

## ver 100: «печатает» пропадал при возврате в идущий чат; пропущенные события хода

- Симптом: открываешь чат, где идёт работа, — видны тул-колы/часть текста, а индикатора
  «печатает» нет; появляется через 1–3 с (на следующем событии). Ощущение, что пока чат не
  на экране, лайв оборвался и восстанавливается только при входе.
- Причины:
  1) wsSyncCtxChips при слиянии записанных шагов с живыми частями оставлял живую текстовую
     часть «открытой» (!done), если она совпадала/была длиннее записанной (комментарий
     «чтобы дельта не создала вторую часть»). Но записанный шаг в базе = сегмент завершён;
     openText мешал liveSetTyping добавить точки → чипы есть, «печатает» нет.
     Теперь при совпадении с завершённой записанной частью живая закрывается (done=true,
     если длиннее — сохраняем её текст, рисуем markdown; иначе берём записанную). После
     перестройки пузыря всегда liveSetTyping(ctx,true) (и в ранних return'ах wsSync).
  2) При возврате в чат с detached-контекстом пузырь просто вставлялся в ленту без
     liveSetTyping — если точки были сняты (шёл текст до ухода), индикатор не возвращался
     до следующего события. Добавлен liveSetTyping(liveEarly,true) при раннем возврате и
     после wsSync в loadSessionNow.
  3) Пока чат не на экране / после resume события хода могли не дойти (resume событий не
     несёт). Живой пузырь оставался в старом состоянии, «догонял» только со следующим
     живым событием. Добавлен wsCatchUpRun(ctx): session.events.since с last_seen=run.gwSeq
     (wsOnEvent сам отбросит уже виденные seq), truncated → prompt.receipt → runFinish.
     Вызывается: в wsResumeAdopt (новый подхват идущего хода по resume) и при возврате
     к detached-контексту (liveEarly/после fetch, только если ctx был detached).
- Тесты 37 (дельта до ухода, пропущенные дельты приходят через since → текст догнан,
  «печатает» сразу), 38 (события пропущены, но шаг уже записан в базу: чип в пузыре,
  открытая часть закрыта, «печатает» виден, текст не размножился). 237 ok, 0 fail.

## ver 101: «страница моргает через 1–2 с после открытия, индикатора нет» — resume до первого кадра

- Живой замер (jsdom + реальный гейтвей, сессия с идущим ходом):
  boot → wsConnect() вызывался ПОСЛЕ `await loadSession(target)`, а в loadSessionNow
  resumeP создавался только при `WST.up` (сокет ещё не поднят) → первый рендер истории
  в ~0.44 с БЕЗ session.resume: ход уже идёт, но клиент ещё не знает (нет живого пузыря,
  нет «печатает»). Затем boot поднимал сокет, gateway.ready → wsOnReady → wsSub/resume →
  wsResumeAdopt (~2.1 с): wsForeignRun ставит histSig=null и отложенный silent-load →
  второй полный renderHistory на ~2.8 с (pop у всех пузырей = «моргание»), «печатает»
  появлялся только тут. Плюс для чата «в работе», начатого с другого устройства, при
  клике из списка рисовался устаревший кэш без пузыря, потом второй рендер.
- Фикс:
  1) `boot()` поднимает `wsConnect()` в самом начале (параллельно checkApi/loadSession).
  2) В loadSessionNow resume ждём всегда, когда WS доступен (не только при WST.up):
     `if (WS_API && !WST.off && (!silent || WST.up)) resumeP = Promise.race([wsSub(id,!silent).catch(()=>null), timeout 5s])`.
     Первый кадр рисуется один раз, уже с подхваченным живым пузырём; wsForeignRun/wsSync
     строят его части (текст → чипы → dots); silent-load после adopt даёт ту же подпись → без
     второго рендера. Замер: live-пузырь с dots в ~0.55 с, один renderHistory (~0.72 с, boot),
     второго нет; DOM истории не пересоздаётся (тест 39).
  3) hardOpen с кэшем: если чат «в работе» (S.busy.has(id) или resumeInfo.running) и своего
     живого ctx ещё нет (ход с другого устройства/Telegram) — устаревший кэш НЕ рисуем;
     ждём resume+REST и рисуем один раз свежую историю + живой пузырь с «печатает» (тест 40).
  Обычный возврат в чат с живым detached-ctx (liveHere && !done) по-прежнему мгновенно из
  кэша с пузырём (тест 26). 247 ok, 0 fail.

## ver 102: название сессии в шапке меняется сразу при переключении

- Симптом: при клике на другую сессию заголовок в шапке обновлялся через 1–2 с.
- Причина: loadSessionNow ставил setTitle только после Promise.all(meta, messages,
  session.resume) — ждал и историю, и resume; заголовки из уже загруженного списка не
  использовались.
- Фикс: `titleById` Map + rememberTitle/knownTitle (список lastRows/fullRows/projRows,
  legacySessions, meta, rename, wsPatchOne, newSession). В loadSessionNow заголовок ставится
  сразу из knownTitle(id) (до сети; если неизвестен — «Новый чат» при смене), а запрос
  /api/sessions/{id} идёт отдельным промисом и обновляет шапку по приходу независимо от
  истории/resume (не блокирует рендер ленты). Переименование (applyTitleLocal) и патчи
  sessions.changed тоже пополняют Map. Тест 41 (мета задержана 500 мс: шапка меняется сразу
  в обе стороны). 252 ok, 0 fail.

## ver 103: новый чат открывается сразу (session.create идёт в фоне)

- Замер на реальном гейтвее: rpc session.create отвечает 1.1–2.7 с (create = commit_local_session
  + resume-снимок в ядре; клиент на это время блокировался и держал старый чат на экране).
- Клиент newSession(projectId) стал оптимистичным: сразу сохраняет черновик старого чата,
  отцепляет его живой прогон, чистит поле/вложение/ленту, ставит «Новый чат», убирает
  hl_session, снимает выделение в списке, open state newPending={current:true, promise}.
  POST /api/sessions (WS session.create) идёт в фоне; по ответу — подставляет id в S.sessionId
  и localStorage, добавляет строку в lastRows/projRows (и рисует список), обновляет шапку.
  Введённый текст НЕ трогается (можно печатать и даже нажать «отправить»).
- send(): если newPending и есть текст/картинка — ждёт newPending.promise; после await
  проверяет, что созданный чат всё ещё активен (user мог уйти в другой), затем отправляет
  уже в новый id. loadSessionNow при уходе ставит newPending.current=false (поздний ответ
  только добавит строку, шапку/ленту не тронет). Ошибка создания — тост и возврат в старый
  чат (его черновик сохранён). newBusy по-прежнему не даёт плодить двойные чаты.
- Тест 42: session.create задержан 600 мс — окно «Новый чат» с пустой лентой открывается
  через 60 мс, id пустой/localStorage очищен; набрали «привет», нажали отправить до ответа —
  после создания S.sessionId=local-ws1, сообщение ушло в prompt.submit с новым id, создан
  ровно один чат. 263 ok, 0 fail.

## ver 104: догрузка после сна/фона — дописывание с анимацией вместо пересборки пузыря

- Симптом: ушёл в фон на 5 мин (в чате 3 чипа), вернулся — 1–2 с висят старые 3 чипа, потом
  WS/тихая перечитка догружает записанные шаги: пузырь мигом заменялся на 7 чипов (моргание).
- Причина: wsSyncCtxChips при изменившемся наборе частей делал agentEl.replaceChildren() и
  строил все части заново — старые чипы исчезали/создавались заново, новые появлялись разом.
- Фикс: инкрементальное обновление в wsSyncCtxChips.
  * Слияние сохраняет `el` у дублей (persisted-копия наследует DOM-узел живой части).
  * Если уже показанные узлы (чипы/текст) идут в том же порядке, что и в новом merged
    (existingSeq === domSeq), пузырь НЕ пересобирается: существующие узлы остаются в DOM
    (те же объекты — не мигают), у чипов на месте обновляется отметка ✓/✗, текст
    перекрашивается markdown'ом только при смене содержимого (_wsKey).
  * Новые чипы/текстовые части вставляются в нужное место (перед следующим существующим
    узлом/точками) с классом `fresh` и inline `animation-delay = min(k,14)*70ms` — появляются
    по очереди, а не все сразу. Устаревшие узлы удаляются точечно.
  * CSS: @keyframes chipIn (opacity+translateY(4px) .26s) и partIn (6px .28s);
    `.chip.fresh`, `.msg.agent>div.fresh`; при prefers-reduced-motion — без анимации.
  * Новые чипы/текстовые части, приходящие вживую (streamEvents), тоже получают `fresh`
    (плавное появление при стриме).
  * Если порядок уже показанных частей изменился — fallback на полную пересборку как раньше.
- Тест 43: 3 живых чипа → добавлены 7 записанных шагов + текст → silent load: старые 3 чипа
  те же DOM-узлы, 4 новых чипа с fresh и разными animationDelay, новый текст fresh, «печатает»
  в конце, один пузырь. 273 ok, 0 fail.

## ver 109: «печатает» пропадает / дубль сообщения+тулколов — закрытие устаревшего текста, догон на пробуждении, граница хода по pending-тексту

- «Печатает» пропадает при переключении/возврате из фона:
  1) В базе промежуточные assistant-строки с tool_calls имеют ПУСТОЙ content (текст
     комментариев пишется только в live-дельты). Если событие tool.start пропущено (фон/сон),
     живая текстовая часть остаётся открытой (curTextPart!=null), wsSync добавляет чипы из
     истории, но liveSetTyping не показывает точки из-за «открытого текста» → пузырь с
     чипами без «печатает» до следующего события. Фикс: в wsSync после сортировки merged
     любая живая открытая текстовая часть, ПОСЛЕ которой в merged есть записанный шаг (_p),
     закрывается (done=true, рисуется markdown); реально стримящийся НОВЫЙ текст стоит в
     конце после всех записанных шагов и остаётся открытым.
  2) visibilitychange (visible) и переподключение WS (gateway.ready, wsSub) теперь вызывают
     wsCatchUpRun для уже существующего живого ctx — догоняются пропущенные дельты/tool-события
     (раньше догон был только при смене чата с detached-ctx).
- Дубль сообщения + тулколов (скрин): гонка на финише/подхвате. История уже содержит
  записанные строки хода (toolcall-чипы + финальный assistant-ответ), resume ещё говорит
  running+pending → создаётся живой ctx и wsResumeAdopt делает liveSetTurnAfter(histMsgs).
  Старая ветка «последняя строка — финальный assistant без tool_calls» ставила границу ПОСЛЕ
  этого ответа → история показывала весь ход (ответ + чипы), а живой пузырь через wsSync/
  catch-up — тот же ответ/чипы: два пузыря. Фикс: в wsForeignRun передаётся текст pending
  (admissionText из resume.pending[].text); в liveSetTurnAfter граница ставится по последнему
  user, если его текст совпадает с pending-текстом (это текущий ход, даже если финальный ответ
  уже записан) — история скрывает весь ход, рисует только живой пузырь; иначе прежняя логика
  (ответ прошлого хода остаётся в истории).
- Дубль текста внутри живого пузыря: wsSync теперь схлопывает части с одинаковым
  нормализованным текстом (финальный ответ из истории + его же дельты, пришедшие replay'ем
  session.events.since после resume) — предпочитает записанную/закрытую часть.
- Страховка: liveHidesRow прячет assistant-строку, если её текст уже есть в текстовых частях
  живого пузыря (гонка на самом финише).
- Тесты 44 (открытый текст + пропущенный tool.start + silent load → чип есть, «печатает»
  вернулся, текст один), 45 (финальный ответ+тулколы в базе + catch-up дельты → один пузырь,
  один ответ, один чип, «печатает»). 281 ok, 0 fail. (В рабочем дереве на момент коммита также
  были правки клавиатуры iPad ver105–108 — вошли в этот коммит как есть.)

## ver 110: холодное переоткрытие — не пустой экран и не «пропавшее» сообщение (снимок ленты), живой пузырь в первом кадре, автопроверка

- Симптом: переоткрыл приложение во время хода — последнего user-сообщения нет, нет ни пузыря,
  ни «печатает», через 1–2 с всё появляется (выглядело как «чат моргнул» / «я ничего не отправлял»).
  Причина: при холодной загрузке in-memory `histCache` пуст, `hardOpen` очищает ленту и ждёт REST
  истории (на сервере ~1–2 с), а `wsConnect()` поднимался ПОСЛЕ загрузки чата — первый кадр пустой.
- Фикс: снимок последней **реально видимой** ленты в `localStorage` (`hl_hist_v1`, до 3 сессий,
  ≤80 строк, обрезанные тексты/тулколы; `saveSnap` в `rememberHist`). В снимок не попадают строки
  идущего хода (`liveHidesRow`), иначе они временно дублировались бы с живым пузырём.
  При `booting` в `loadSessionNow` `cached = histCache || loadSnap(id)` рисуется сразу, даже если
  `waitLive`; свежий REST потом незаметно заменяет тем же содержимым (в `.bulk`, без анимаций).
- `send()` и `steer()` сразу дописывают оптимистичное сообщение в снимок (`snapAppend`) — если
  приложение выгрузят сразу после отправки, сообщение не исчезнет при холодном открытии.
- `wsConnect()` вызывается ДО `loadSession(target)` в `boot`: `session.resume` приходит раньше
  истории, живой пузырь/«печатает» появляются в первом-втором кадре (проба: 0.3–0.4 с).
- Инструмент для проверки без пользователя: `tools/livecheck.mjs` — открывает на реальном
  гейтвее текущую/заданную сессию в jsdom (тёплый запуск → снимок → холодный запуск со снимком →
  переключение), проверяет: время до первого контента, отсутствие пропаданий/вспышек дублей,
  наличие последнего user-сообщения, «печатает» при busy, дубли. Лог `/root/work/livecheck.log`.
  Запуск: `node tools/livecheck.mjs [sid] --seconds=5`. Сейчас: первый контент 0.3 с, OK.
- Тесты 281 ok/0 fail (без новых unit-тестов, живая проба — отдельный инструмент).

## ver 111: возврат из фона без своего живого ctx (сообщение/ход пришли, пока спали) + плавное «дописывание» готового текста

- Исправление диагноза ver 110: пользователь сообщил, что экран НЕ был пустым и старый чат
  не стирался — просто в нём не появлялось новое сообщение и не было живого пузыря/«печатает»
  до повторной перезагрузки. Причина: `visibilitychange` вызывал `loadSession(silent)` только
  `if (S.runs.has(S.sessionId) && !done)` — если ход/сообщение пришли из Telegram, пока вкладка
  спала, своего ctx не было и открытый чат вообще не перечитывался. Теперь на visible ВСЕГДА
  `loadSession(S.sessionId, { silent: true, forceResume: !!WS_API })`; `forceResume` заставляет
  `wsSub(id, true)` перечитать `session.resume` (кэш мог говорить running:false) — если ход идёт,
  history+resume приходят вместе и живой пузырь/«печатает» подхватываются до отрисовки.
  Тест 46 (старый чат на месте, новое сообщение видно ровно один раз, живой пузырь с точками).
- Плавное появление текста, готового пока приложение было скрыто: в `wsSync` новая ЗАКРЫТАЯ
  текстовая часть (`p.done`) получает `fresh revealHost` (родитель не мигает целиком), а
  `revealDoneText(el, baseDelay)` оборачивает куски слов (2–24 шт., ~2+ слов на кусок) в
  inline-спаны `.rw` с растущей `animation-delay` (16–42 мс шаг, старт после задержки чипов);
  CSS `@keyframes chunkIn{opacity:0→1} .rw{animation:chunkIn .38s ease both}`, при
  prefers-reduced-motion анимация выключена. Markdown-структура/высота пузыря не меняются
  (спаны inline). Короткие тексты (<40 символов / <8 слов) остаются как были. Тест 47.
- 292 ok / 0 fail. tools/livecheck.mjs проходит (холодное открытие 0.3 с, без вспышек).

## ver 112: своё сообщение из веб-аппа не должно пропадать (окно 100 строк + оптимистичные сообщения)

- Уточнение: пользователь работает ТОЛЬКО в веб-аппе; теория ver111 про «ход пришёл из Telegram»
  неверна. Реальные механизмы, из-за которых после переоткрытия/возврата в чат пропадало его
  сообщение (и не появлялось до повторной перезагрузки):
  1) **Окно `limit=100` тонет в тулколах.** Одна пара assistant(tool_calls)+tool = 2 строки;
     длинный ход легко даёт >100 строк, и первая страница `order=latest` уже НЕ содержит
     user-сообщение, которым этот ход начат. `renderHistory` его не рисует; старые сообщения
     при этом на экране (пользователь видит «чат как был, только моего сообщения нет»),
     а `loadOlder` сам не срабатывает, если лента уже заполнена. Фикс: в `loadSessionNow`
     ДО отрисовки догружаем предыдущие страницы (`offset`, до 4 страниц по HIST_PAGE), пока
     на странице не будет ≥2 видимых user-сообщений и ≥4 видимых пузырей. Тест 49 (58
     пар tool-строк, сообщение пользователя догружено).
  2) **Оптимистичное сообщение исчезало при перечитке.** `send()`/`steer()` рисуют пузырь
     сразу, но в базу строка попадает чуть позже (или steer-строка не пришла в очередной
     выборке); любой `renderHistory` (возврат из фона, тихая перечитка) пересобирал ленту
     из `histMsgs` без него — сообщение пропадало до ручной перезагрузки. Фикс:
     `localPendingUsers` (sid → список своих отправленных user-строк); `mergeLocalPendingUsers`
     добавляет их в histMsgs при каждой загрузке, пока в истории нет строки с тем же текстом
     (после появления — убирает локальную, без дубля). Работает и для обычного send, и для steer.
     Тест 48 (steer, которого ещё нет в истории, переживает renderHistory).
- 298 ok / 0 fail. tools/livecheck.mjs OK.


## ver 113: «моргание через 1–2 с после перехода в чат» — мягкий патч истории вместо полной перерисовки

- Живой замер (`/root/work/rendertrace.mjs`): при каждом возврате в чат с кэшем
  `renderHistory` вызывался ДВА раза: сначала из кэша при hardOpen, затем ~1.1–1.7 с спустя
  из свежей истории (histSig изменился — например, из-за новых строк/степени хода). Второй
  вызов делал `log.replaceChildren(frag)` → вся лента пересобиралась заново, видимое «моргание».
- Фикс: `renderHistory` теперь сверяет новый набор пузырей (detached fragment, у каждого
  `data-hist="1"`) с уже нарисованным. Если старые исторические узлы есть — мягкий режим:
  общий префикс/суффикс по `outerHTML`, вставляются только новые узлы середины и удаляются
  только старые изменившиеся; неизменившиеся пузыри — те же DOM-узлы. Одинаково → DOM не
  трогаем и скролл не дёргаем; новое сообщение → вставляем только его; догрузка старых →
  вставляем перед старыми; удалённые хвосты → удаляем только их. Устаревшие не-исторические
  `.msg` (старый живой пузырь завершённого ctx, оптимистичные user) удаляются; активный живой
  пузырь и busy-маркер остаются. Полный `log.replaceChildren` — только когда истории на
  экране ещё нет (после hardOpen/очистки/первого рендера). `log.animate` — только на полном.
  Диагностика: `window.__hlRenderLog` (кольцо 80: full/soft/changed/plus/minus).
- Все места полной перерисовки/очистки ленты: `loadSessionNow` hardOpen (`log.replaceChildren()`),
  первичный `renderHistory` без старых узлов, ошибки загрузки истории, удаление чата; `loadOlder`
  и обновления истории теперь мягкие; живые части (`wsSync`) по-прежнему патчатся точечно.
- Тест 50: кэш → свежая история с новым сообщением — старые пузыри те же DOM-узлы, новый
  добавлен, в `__hlRenderLog` есть soft-патч. 302 ok / 0 fail. `tools/livecheck.mjs`: при
  переключении туда-обратно узлы истории сохранены=true (6), soft=1.


## ver 115: остаточные «моргания» при переходе в активную сессию — полоска загрузки, живой пузырь и общий fade

- Полоска загрузки (`.pbar`) показывалась через 150 мс даже если кэш уже нарисован: она
  появлялась и исчезала через ~0.8 с поверх той же ленты. Теперь `spinT` не добавляет pbar,
  если в ленте уже есть `.msg` (кэш или живой пузырь).
- Полная отрисовка истории при уже показанном живом пузыре (resume пришёл раньше REST, кэш
  пропущен из-за waitLive): `log.replaceChildren(frag)` сносил живой пузырь, потом
  loadSession прикреплял его снова — пузырь исчезал/появлялся (визуально моргание). Теперь
  при `!soft` и активном живом `ctx.agentEl` внутри ленты старые дети (кроме него) удаляются,
  история вставляется ПЕРЕД ним (`log.insertBefore(frag, liveKept)`), сам узел не пересоздаётся.
- Общий `log.animate` (fade 400 мс) включается только на первой отрисовке пустой ленты
  (`!soft && !liveKept && !hadAnyMsg`): если на экране уже что-то было (кэш/живой пузырь),
  повторного fade поверх того же содержимого нет.
- Проверка живым пробником: переключение other → активный чат даёт 1 рендер (`an:false`),
  pbar не появляется, мутаций после первой отрисовки нет. 302 ok / 0 fail.


## ver 116: дубли сообщений и «моргание» после перезагрузки/перехода — база пересоздаёт строку с новым id

- Найдено в `state.db`: одна и та же запись лежит дважды с одинаковыми `timestamp`/`message_uid`/
  содержимым, но разными id (например 101130 active=0 и 101175 active=1; 97551/97663 и др.).
  API отдаёт только active=1, но снимок/кэш клиента, сохранённый до пересоздания строки,
  хранит старый id. `mergeMsgs` склеивал старые и свежие строки ТОЛЬКО по id → в `histMsgs`
  оставались обе копии (старый id + новый id), и в ленте рисовался дубль сообщения.
  Тот же механизм давал «моргание» при открытии чата: кэш рисовался сразу, свежая история
  через ~1 с добавляла строку с новым id, и `renderHistory` дописывал второй такой же пузырь
  (внешне — перерисовка/дубль, хотя визуально контент «не менялся»).
- Фикс: `msgKey` теперь строит ключ по содержимому (роль + timestamp + tool_call_id/ids +
  текст/массив контента), а не только по id. При склейке страница (свежая) заменяет старую
  копию с тем же содержимым → дубля нет. `loadOlder`/`mergeMsgs`/seen-наборы используют тот же
  ключ. Тест 51: снимок с id 9/10 + свежая история с id 50/100 (тот же текст/время) → в ленте
  2 пузыря, каждое сообщение один раз. 305 ok / 0 fail.


## ver 117: дубль простого ответа (без тулколов) — свой ctx без admissionText + финальный ответ, записанный до конца потока

- Проверка чата «Уводит машину влево после развала» (`local-b8c3…`): в state.db и в API ровно
  2 строки (user + assistant), дублей в базе нет — значит дублировал DOM, после перезагрузки
  всё чисто. Механизм: простой ход без тулколов; финальный ответ уже записан в базу, а resume
  ещё говорит running / вкладка вернулась из фона. У собственного ctx (создан `send()`) не было
  `admissionText`, поэтому `liveSetTurnAfter` не мог опознать, что финальный assistant-ряд
  относится к ТЕКУЩЕМУ ходу, и ставил границу ПОСЛЕ ответа. В итоге история рисовала ответ
  пузырём, а живой пузырь получал тот же ответ из wsSync/дельт/`message.complete` — два пузыря.
  Плюс, если поток дельт приходил после wsSync, в живом пузыре появлялись две текстовые части
  с одинаковым текстом (`persisted done` + `open`).
- Фиксы:
  1) `send()` кладёт `admissionText: text` в свой ctx (как это уже делал resume).
  2) `liveSetTurnAfter`: финальный assistant-ряд считается ответом текущего хода и при
     отсутствии/несовпадении `admissionText`, если его timestamp ≥ `ctx.startedAt - 3 c`
     (записан, пока живёт этот ctx).
  3) `liveDedupeTextParts(ctx)`: схлопывает текстовые части с одинаковым нормализованным
     текстом (оставляет открытую/живую, убирает раннюю persisted-копию и её DOM-узел);
     вызывается при paint дельт, `liveCloseText` и в терминальном событии.
- Тест 52: resume running, финальный ответ уже в базе, затем приходит его же дельта → один
  пузырь, одна текстовая часть, ответ один раз. 308 ok / 0 fail.


## ver 118: «моргание» и прыжок вниз при чтении старого чата — безусловный pinBottom после тихой перечитки + диагностика на сервер

- Симптом: читаешь чат без активной работы, иногда (несколько раз) страница «моргает»/
  перерисовывается и прокручивается в самый низ.
- Причина: в конце `loadSessionNow` стоял безусловный `pinBottom()`. Любая тихая перечитка
  (возврат из фона/visibility, реконнект WS в `wsOnReady`, обновление после прогона и т.п.)
  швыряла читающего вниз, даже если история не изменилась. Плюс при переприкреплении живого
  ctx в `loadSessionNow` был безусловный `log.scrollTop = log.scrollHeight`.
- Фикс: в конце `loadSessionNow` — `if (hardOpen) pinBottom(); else if (S.stick) follow();`
  (переключение чата — вниз, тихая перечитка — только если пользователь и так у нижнего края).
  Привязка ctx при silent-загрузке тоже не сбрасывает скролл, если пользователь читает выше.
- Диагностика без консоли на устройстве: POST `/diag` в `serve.py` пишет JSON-строки в
  `/root/work/ui-diag.log` (ротация 4 МБ). Клиент шлёт события: `loadSession` (silent/
  forceResume + stack), `render` (full / changed: old,new,plus,minus, wasAtBottom, anim),
  `jumpBottom` (top/h). В браузере также кольца `window.__hlRenderLog`, `__hlScrollLog`,
  `__hlDiag`. Если снова моргнёт — по логу видно, что именно пришло: рендер, прыжок скролла
  или тихая перечитка, и из какого места.
- Тест 53: тихая перечитка при S.stick=false — pinBottom не вызван, S.stick остался false,
  те же DOM-узлы, нет full/changed рендера и прыжков скролла. 313 ok / 0 fail.


## ver 119: зелёная точка «ответ готов, не прочитан» — общая между устройствами (как в официальном десктопе)

- Как у официального (apps/desktop session-unread.ts, session-unread-remote.ts): зелёная точка =
  «finished — unread». Два слоя: локальные persisted-маркеры/seen-counts (переживают рестарт
  одного устройства) и backend-derived `unread` (`last_read_at` watermark vs активность;
  `session_unread` в persistence). Открытие чата → PATCH unread:false (watermark=now);
  ручной toggle/mark-unread → PATCH unread:true (last_read_at=0). В официальном браузерном
  webui (web/src) такого индикатора нет — он есть в desktop; у нас раньше был только
  localStorage `hl_marks` на одном устройстве, поэтому на другом устройстве точки не было.
- Реализовано для нашего веб-клиента через уже существующий backend-механизм:
  - serve.py: GET `/read-state` → `{unread:{sid:true}, last_read_at:{sid:ts}}` из state.db:
    `unread = last_read_at не NULL и (last_read_at == 0 или MAX(message.timestamp)/last_activity_at > last_read_at)`
    (та же формула, что `session_unread` ядра). Кеш 0.6 с, сбрасывается после успешного PATCH unread.
  - клиент: `UNREAD_SET`/`UNREAD_DIRTY` + `serverUnread(sid)`; `dotClass` использует серверный
    unread (локальные marks — только fallback пока `/read-state` ни разу не ответил).
  - запись read-состояния через `PATCH /api/sessions/{id} {unread:false|true}` (same-origin
    прокси serve.py, как rename): открытие чата/возврат из фона/отправка сообщения ставят
    watermark прочитанным (`unread:false`), watched-финиш ставит read (watermark=now),
    не-watched финиш (фон/другое устройство/закрытое приложение через watermark) → unread.
  - `refreshReadState()` вызывается на boot, при `sessions.changed`, в `loadSessionList` и раз в
    6 с, пока страница видима; `setSessionUnread` оптимистично красит точку и шлёт PATCH с
    защитой от перетирания свежей записью старым GET (5 с).
- Тест 54: сервер unread u1=true → на чистом localStorage (другое устройство) точка зелёная;
  открытие u1 → PATCH unread:false, точка гаснет и на сервере; finishMark(false) → PATCH
  unread:true, точка снова зелёная и видна на втором «устройстве»; watched-финиш — точки нет.
  323 ok / 0 fail.


## ver 120: повтор анимации тулколов при возврате в чат (переоткрытие/переключение)

- Симптом: пришли в чат после фона — новые persisted-чипы плавно дописались (как надо);
  ушёл в другой чат и сразу вернулся — чипы (особенно средние, догруженные wsSync) снова
  плавно появляются, хотя уже были показаны.
- Причина: классы анимаций (`fresh` на чипах/текстовых частях, `pop`/`pop`-правила `.msg`,
  `.rw`, `revealHost`) добавлялись один раз и НИКОГДА не снимались. При переключении чата
  живой пузырь `ctx.agentEl` отцепляется от DOM и при возврате вставляется обратно; браузер
  перезапускает CSS-анимации для узлов с оставшимися классами — чипы «дописываются» ещё раз.
- Фикс:
  - `calmAnimations(root)` — снимает с уже показанного живого пузыря `fresh/pop/revealHost/rw`
    и ставит `style.animation = "none"` на корень/узлы; вызывается перед reattach
    `ctx.agentEl`/`ctx.userEl` в `loadSessionNow` (и в `liveEarly`-ветке, и в поздней).
  - пузырь `.msg` теперь получает класс `pop` только при живом создании (не в history-фрагменте),
    класс снимается по `animationend`/таймауту 700 мс; CSS `.msg.pop`/`.msg.user.pop`.
    Пересоздание/перевставка пузыря больше не перезапускает pop.
  - новые события после возврата по-прежнему получают fresh-анимацию (calm не мешает новым узлам).
- Тест 55: живые события 1,2; persisted 1..4 догружены fresh; ушли в другой чат и вернулись —
  те же узлы, fresh/pop = 0, animation none; новый tool.start после возврата снова fresh.
  329 ok / 0 fail.


## ver 121: плавный рост живого пузыря при приходе тулкола (чат на экране)

- Раньше чип появлялся с chipIn, но высота пузыря росла на строчку мгновенным прыжком (layout reflow).
- `animateBubbleGrowth(host, oldH)` (FLIP по высоте): перед вставкой чипа запоминаем высоту
  живого пузыря; после вставки фиксируем `height=oldH` + `overflow:hidden`, затем в rAF
  ставим `transition: height .2s cubic-bezier(.2,.8,.2,1)` к новой высоте; по transitionend/
  260 мс очищаем inline height/overflow/transition (снова auto). Если S.stick — 240 мс
  подтягиваем низ (`follow()`), чтобы лента не отрывалась. Учитывает prefers-reduced-motion
  и только подключённый к DOM пузырь.
- Вызов в `streamEvents` → `tool.started` (тот же путь, что WS-кадры через sseFromRun).
  Тест 56: старая высота зафиксирована, через кадр едет к новой с transition, потом стили сняты.
  332 ok / 0 fail.


## ver 122: плавное появление финального текста после скрытого приложения

- Симптом: финальный ответ сгенерировался, пока приложение было не на экране; при открытии
  текст появлялся рывком без анимации.
- Причины: (1) живой пузырь/часть текста уже существовали и были отрисованы скрытыми —
  `wsSync` видел тот же элемент и не запускал `revealDoneText`; (2) прогон завершился, ctx
  удалён, финал пришёл как новая строка истории — `renderHistory` вставляет пузырь без
  reveal-анимации; (3) `wsSync` для новых done-частей запускал reveal сразу, даже если
  вкладка скрыта (анимация проигрывалась в фоне и к возврату заканчивалась).
- Фикс:
  - `textPartInView(ctx)` (видимый документ + текущая сессия + пузырь в DOM + не detached);
  - `noteTextDone(ctx, part)`: если текст закрылся/финализировался не на экране, ставим
    `_pendingReveal`; вызываетcя в `liveCloseText`, `liveFinalPaint`, `run.completed`/
    `assistant.completed`, `wsSync` (закрытая persisted-версия поверх живой);
  - `flushPendingReveals(ctx)` после reattach/wsSync в `loadSessionNow`: раскрывает
    отложенные части через `revealDoneText` (`.rw`-куски) один раз (`_revealed`);
  - `wsSync` при создании новой done-части анимирует сразу только если `textPartInView`,
    иначе откладывает;
  - возврат из фона: `hiddenBase = {sid,key}` (последний финальный assistant-ответ на
    экране до ухода) запоминается на `visibilitychange hidden`; на `visible` в
    `loadSession` передаётся `revealFinal`; после загрузки, если `assistantFinalKey(histMsgs)`
    изменился — раскрываем живую done-часть (`revealLivePart`) либо последний текстовый
    пузырь истории (`revealLastHistoryFinal`).
- Тесты 57 (финал только в истории → .rw-куски на новом пузыре, старый не затронут) и
  58 (часть текста уже была в живом пузыре, финал пришёл скрыто → тот же пузырь, без дубля,
  .rw-куски). 338 ok / 0 fail.


## ver 123: живой тулкол — медленнее и синхроннее

- По фидбеку: 200 мс рост пузыря + 260 мс проявление чипа слишком быстро.
- Теперь оба 380 мс с одинаковой кривой `cubic-bezier(.22,.85,.25,1)`:
  `.chip.fresh` → `chipIn .38s`, `animateBubbleGrowth` → `LIVE_GROW_MS=380` (height transition .38s,
  сброс inline-стилей через 460 мс, follow низа 400 мс). Сдвиг чипа чуть больше (5px).
  Тест 56 проверяет .38s у transition и у CSS чипа. 339 ok / 0 fail.


## v: 127: карточки clarify/approval в web-клиенте — событийные local/gui и восстановление из resume

- Симптом: агент прислал clarify-карточку и ждёт, в web-клиенте карточки нет; ход висел до
  таймаута (10 мин). В сессии source=gui (local-слой) clarify/approval публикуются как
  СОБЫТИЯ сессии `clarify.request` / `approval.request` (gateway/session_pending_controls.py),
  а не как JSON-RPC server request. `wsOnEvent` искал живой run и молча терял событие.
- Плюс: server request мог прийти, когда в клиенте нет живого run (после reattach / resume), а
  `open_requests` / `prompts` из `session.resume`/`session.events.since` не обрабатывались.
- Фикс:
  - `wsOnEvent` до поиска run ловит `clarify.request`/`approval.request`, `*.settled`,
    `request.cancel`; `wsOnPromptEvent` -> `approvalCard(null, null, _mode:"event")`.
  - Ответ событийной карточки: `rpc("clarify.respond"|"approval.respond",
    {session_id, execution_generation, prompt_id, answer|choice})` (канонические методы
    session_controls; не зависят от runId).
  - `wsOnServerRequest` теперь сам сразу рисует карточку (ctx=null допустим), не только через
    frame живого run; ответ server request по-прежнему response-кадром через REST-перехват
    (`WST.sreq`, `clarify` → `{answers:{qid}, outcome:"submitted"}`, `approval` → `{choice}`).
  - `loadSessionNow` сохраняет `resumeR` и после reattach применяет `wsApplyResumePayload`:
    `r.prompts` (ждущие local/gui карточки) и `r.open_requests` (srq); `wsCatchUpRun` также
    обрабатывает `since.open_requests`.
  - `S.cards`-очередь умеет хранить карточки без ctx (событийные); `flushCards` рисует их при
    открытии чата; `S.approvals`-дедуп по `_sig` (`clarify:<prompt_id>` / `clarify:<srq>`).
  - `clarify.settled`/`approval.settled`/`request.cancel` удаляют карточку по data-prompt/id
    и из очередей.
- Тесты 59 (событийный clarify local/gui → карточка → clarify.respond → settled убирает),
  60 (resume.prompts восстанавливает карточку), 61 (srq clarify без живого run рисуется и
  отвечает response-кадром). 350 ok / 0 fail. Живой livecheck на local-сессии — OK.
- В рабочем дереве также сохранён незакоммиченный фикс параллельного агента (v126: фокус в поле
  ввода при «Новый чат», тест 30) — вошёл в этот коммит вместе с нашим v127.


## v: 128: возврат морганий — чужие ходы тянули вниз; медленный resume держал пустой экран; диагностика

- Логи /diag (13:30): `jumpBottom` на текущем чате без render/switch — ровно при старте хода из
  другого клиента (Telegram). `wsForeignRun` и `attachRun` звали `scrollBottom(true)` безусловно,
  даже если пользователь читал старые сообщения. Теперь `if (S.stick) follow()` — лента не
  прыгает вниз у читающего; свой send по-прежнему pinBottom.
- Логи /diag (13:26, планшет): hardOpen чистил log сразу, REST истории для f19cad9c ответил за
  0.14 с (4.8 КБ), но `renderHistory` случился через ~2.3 с — клиент ждал `session.resume` в
  Promise.all; всё это время пустой экран («белый» на светлой теме). Теперь история рисуется
  сразу: resume ждём максимум 180 мс; если не успел — рисуем историю, а когда resume ответит,
  тихая перечитка подхватит живой пузырь/подсказки (повторный kick после завершения load).
- Диагностика на будущее (если моргнёт без этих причин): `jumpBottom` пишет stack;
  `render` full — stack+force (без throttle); добавлены `wsReady`, `wsDown`, `vis`,
  `pageshow`, `pagehide`, `send`, `inputFocus`. Смотреть /root/work/ui-diag.log.
- Тесты 62 (чужой ход при S.stick=false не вызывает jumpBottom), 63 (resume 1.8 с не держит
  пустой экран, история видна, после позднего resume без дубля). 354 ok / 0 fail.


## v: 129: не очищать ленту до готовности новых данных (по уточнению владельца)

- Владелец прав: если данные те же — DOM не трогаем; если меняются — заменяем/дорисовываем
  только изменившиеся пузыри, и только после того как новые данные загружены (без пустого/белого
  экрана). Причина белого экрана была не только в медленном resume: `loadSessionNow` на hardOpen
  делал `log.replaceChildren()` ДО запроса, а `renderHistory` следом запускал `log.animate` fade
  с opacity 0 на каждый переход (hadAnyMsg=false).
- Теперь:
  - hardOpen НЕ очищает log: старый чат остаётся видимым, пока не пришла история нового
    (или пока не отрисован кэш). `logOwner=null` на время загрузки — renderHistory не делает
    soft-diff чужой ленты, а wsForeignRun/attachRun/flushCards не вставляют новое в старую ленту.
  - renderHistory: `soft = (logOwner === S.sessionId) && oldHist.length > 0` — при возврате в
    чат с кэшем свежая история патчит только изменившиеся пузыри (DOM неизменившихся остаётся);
    при первом открытии/без кэша — один полный рендер после готовности данных.
  - `hadAnyMsg` при замене старого чата = true → общий `log.animate` fade не запускается
    (именно он давал «белую вспышку»); анимации новых пузырей/чипов/текста сохранены.
  - Ошибка загрузки hardOpen по-прежнему очищает (нельзя оставлять старый чат под новым id).
- Тест 64: переход old1 → new1 с задержкой истории 420 мс — всё время виден старый контент,
  затем замена на новый, `log.animate` не вызван. 359 ok / 0 fail (тесты 62–63 ранее).


## v: 130: откат v129 — переключение чатов снова очищает ленту и даёт fade (как нравилось)

- Уточнение владельца: при переключении на ДРУГОЙ чат лента должна очищаться и fade-анимация
  остаётся (как было) — v129 зря убрал очистку/подавил fade. Проблема только в ОТКРЫТОМ чате:
  при приходе новых данных без реальных изменений он не должен перерисовываться/прыгать.
- Откат v129: hardOpen снова `log.replaceChildren(); logOwner=null;`; `soft = oldHist.length>0`;
  wsForeignRun/attachRun/flushCards снова работают как до v129; `log.animate` fade при
  переключении снова запускается (hadAnyMsg=false после очистки). Оставлены полезные фиксы
  v128 (чужой старт не тянет вниз без S.stick; resume-ожидание ≤180мс; диагностика) и
  добавлен stack в диагностику soft-render (kind render full:false changed:true stack).
- Тест 64 переписан: переключение old1→new1 сразу очищает `#log` и показывает новый чат с
  fade (log.animate вызван). Тесты 62–63 (чужой старт не прыгает, медленный resume не держит
  пустой экран) сохранены. 358 ok / 0 fail.


## v: 132: быстрые тулколы подряд — рост пузыря больше не замирает

- Симптом: во время работы бабл перестаёт расширяться, тулколы идут дальше, пузырь уходит
  вверх (выглядит как обрезание/остановка роста).
- Причина: `animateBubbleGrowth` на каждый чип ставил inline `height` + `overflow:hidden` и
  transition 380 мс. Если следующий чип приходил раньше конца (агент часто делает несколько
  инструментов подряд), замер `newH` делался, пока старая inline-высота ещё зафиксирована:
  rect возвращал прежнюю высоту, условие `newH > oldH` не выполнялось — пузырь оставался
  зафиксированным/клипал новые чипы до таймаута 460 мс; таймауты прошлых анимаций могли
  снимать стили посреди новой.
- Фикс: состояние анимации на узле (`host._grow`), `cancelBubbleGrowth(host)` + сброс
  inline height/overflow/transition перед замером; при новом чипе прошлая анимация отменяется
  (rAF/timer/interval/transitionend), затем измеряется естественная высота и запускается
  новый переход от текущей видимой высоты к новой; done проверяет `host._grow === st`,
  чужие таймеры не могут сбросить новые стили. `calmAnimations` тоже отменяет активный рост.
- Тест 65: первый рост 100→120 фиксируется, второй чип во время анимации продолжает рост до
  140 (старый код замирал на 120), после чего стили сняты. 363 ok / 0 fail.
- В том же рабочем дереве/коммите сохранена незакоммиченная правка параллельного агента
  (v131: `paintText` во время стрима обновляет markdown не чаще 400 мс, хвост дорисовывается
  таймером; тест 23 адаптирован) — коммитим вместе, версия BUILD v: 132.


## v: 133: поиск по чатам (спотлайт) + serve.py `GET /sessions/search`

- Зачем: в списке 60 последних строк из ~490 видимых сессий, по фрагменту из сообщения
  разговор руками не найти. Официальный поиск (`/api/sessions/search`) живёт на
  dashboard-сервере (`web_server`), наш `api_server` на 8642 его не отдаёт (404).
- Сервер (`serve.py`, только local network): `GET /sessions/search?q=…&limit=20` читает
  `state.db` в режиме `mode=ro`. Видимые сессии = фильтр списка (HIDDEN_SOURCES, не архив,
  не hidden, message_count>0). От 3 символов. Ищет: FTS5 `messages_fts` с префиксами
  (`слово*`, слова через AND, не больше 8 токенов; `\w+` — синтаксис FTS не ломается),
  плюс совпадения по названию/id (в Python: SQLite `lower()/LIKE` не понимает регистр
  кириллицы).
- Важно про скорость: БЕЗ `ORDER BY rank` — на коротких/частых запросах rank-сортировка
  доходит до 0.8 с, обычный скан `LIMIT 240` hits — ~0.05–0.15 с (91k сообщений, 626 МБ).
  Текст сообщений читаем только для итоговых ≤20 сессий; сниппет строим в Python
  (`_search_snippet`, окно ±70/90 символов, маркеры `\x01…\x02`), потому что FTS
  `snippet()` для сотни строк стоит сотни миллисекунд. Замеры: ~0.04–0.4 с на запрос.
- Ответ: `{q, results:[{id, title, snippet, role, started_at, last_active}]}`; одна строка
  на сессию (самый свежий совпавший фрагмент), совпадения по названию/id первыми, остальные
  по свежести. Для совпадения по названию snippet пустой (название уже в строке), для id —
  `ID: …`.
- Клиент: иконка-лупа в правом углу `.dhead` (подвал не трогали: в 296px сайдбара третья
  кнопка обрезала бы версию). По клику — спотлайт `#search`: десктоп/iPad — панель 560px
  сверху по центру с затемнением; телефон (<600px) — на весь экран, `bottom: var(--kb)`
  чтобы быть над клавиатурой. Debounce 250 мс, минимум 3 символа, счётчик `SRCH.seq`
  отбрасывает старые ответы, спиннер в поле. Результат: заголовок, сниппет с `<mark>`
  (маркеры превращаются в `<mark>` ПОСЛЕ `escapeHtml`), дата + проект. ↑↓/Enter/Esc,
  клик по подложке и «Отмена» закрывают. Выбор: закрыть спотлайт и drawer → `loadSession`.
- Тест 66 (jsdom): иконка в `.dhead`, короткий запрос не уходит, debounce/спиннер,
  разметка сниппета с `<mark>`, клик/Enter открывают чат, Esc/крестик/пустой результат,
  подвал не изменился. 390 ok / 0 fail.


## v: 134: индикаторы после сна/другого устройства — жёлтые «в работе» и зелёные «не прочитано»

- Жалоба: после работы на компьютере на планшете у сессий без работы висели жёлтые точки
  (`dot run`), у давно прочитанной сессии — зелёная (`dot done`); перезапуск клиента убирал
  жёлтые, зелёная оставалась.
- Причины:
  1) S.runs на планшете хранил контексты ходов, финиш которых планшет пропустил (спал/фон).
     `dotClass` считает `dot run` по `S.runs.has(sid)`; reconcile не было, жёлтая висела до
     перезапуска. `/live`/`active_list` обновляли только S.busy, но не S.runs.
  2) `applyBusySet` при пассивном переходе busy→idle для не-текущей сессии делал
     `setSessionUnread(id, true)` (PATCH unread:true = last_read_at 0), затирая «прочитано»,
     если ответ уже прочитан на другом устройстве. `finishMark(sid,false)` делал то же вслепую:
     запоздалый финиш с другого клиента мог перетереть чужое прочтение.
- Фикс:
  - `noteFinishedUnread(sid)`: после не-watched финиша не пишем unread:true вслепую; ждём
    `/read-state` (0.7с/1.8с, переждать кеш 0.6с), ставим unread:true только если у сессии
    нет last_read_at (никогда не трекали прочитанность). Иначе сервер сам решает по
    last_active vs last_read_at; чужое «прочитано» не перетирается.
  - `READ_LAST_AT` сохраняет карту last_read_at из /read-state; `finishMark(false)` сбрасывает
    UNREAD_DIRTY для sid (свежий финиш не должен 5с глушиться старой локальной «прочитано»).
  - `reconcileStaleRuns()`: на visibilitychange и в applyBusySet сверяет контексты S.runs,
    которых нет в active_list/с подходом после сна, с сервером (prompt.receipt для WS-ходов
    или /v1/runs/{id}); terminal → runFinish или reapStaleRun (удалить ctx, clearRun, снять
    карточки, finishMark, refreshDots). wsForeignFinish проверяет `ctx._reaped`. Жёлтая точка
    пропадает без перезапуска.
  - Тест 54 расширен (запоздалый finishMark(false) поверх чужого прочтения не ставит true);
    тест 67: пассивный busy→idle не обнуляет чужой last_read_at, нетрекнутая новая сессия
    получает unread:true, зависший S.runs с terminal receipt снимается и жёлтая точка уходит.
    399 ok / 0 fail.
- Данные: у сессии «Оценить olx-ua-mcp вместо OLX API» (local-0fc5cf46…) после бага был
  last_read_at=0.0; исправлено PATCH unread:false (теперь прочитана).


## v: 135: «печатает» сразу при переключении в чат с работой; не подменять пузыри, пока печатаешь

- Жалоба: после переключения в чат с идущим ходом индикатор «печатает» появлялся ~0.5 с;
  пока печатаешь сообщение, предыдущий бабл «перемогивал»/моргал. В ui-diag.log:
  inputFocus 16:12:48, send 16:13:56, а между ними 16:13:02 soft-render `old 11 → newer 19,
  plus 8, minus 0` — молчаливая перечитка добавила 8 строк истории и подменила пузырь
  прямо во время набора. Ещё раньше resume в локальной сессии отвечает ~0.5 с, а мы
  ждали его только 180 мс (v128), поэтому живой пузырь с «печатает» приходил после
  первой отрисовки.
- Фикс:
  1) `showPendingTyping(id)` / `clearPendingTyping()`: на hardOpen, если `S.busy`/`knownRun`/живой
     WS-run говорит, что чат в работе, сразу рисуем временный пузырь с точками (`.pending-typing`,
     классы `busy placeholder`); его снимает живой пузырь при `wsResumeAdopt`/`wsForeignRun`/
     `finishMark` (и `applyBusySet`, если работа кончилась). `hadAnyMsg` игнорирует
     `.pending-typing`, поэтому fade-анимация при переключении остаётся; после финиша
     подавляется `BUSY_SUPPRESS_MS` (кэш resumeInfo/busy не должен давать фальшивые точки).
  2) Поздний `session.resume` (после 180 мс окна): в `resumeP.then` сразу `wsResumeAdopt`, не ждём
     ещё и REST-перечитку; поздний silent load только досинхронизирует.
  3) Пока в поле есть текст (`getText()`), silent-обновление открытой ленты НЕ рендерим:
     `deferSilentRenderWhileTyping(id)` откладывает (600 мс, повтор пока печатает; если начался
     живой ход — выходим, его ведёт живой пузырь). Иначе законченный ответ/новые строки истории
     подменяли пузырь под курсором.
  4) Диагностика: `build` в каждом /diag-событии, `why` у render (cache/open/silent/older),
     `loadSession` пишется всегда (force, не режется 80мс-троттлингом).
- Тесты 68 (переключение в busy-чат: через 140 мс точки уже видны, поздний resume снимает
  плейсхолдер, живой пузырь подхвачен, индикатор один) и 69 (silent-обновление с новым
  ответом при наборе не меняет ленту, после очистки поля доезжает один раз). 408 ok / 0 fail.


## v: 136: плавная замена изменившихся блоков истории (не мгновенная подмена/моргание)

- Уточнение владельца: в 16:13:02 пузырь не «плавно заменился», а подменился мгновенно —
  мягкая замена была только в плане; soft-diff делал remove/insert и сносил завершённый живой
  пузырь (и live-user), вставляя новый из истории → визуально моргание.
- Теперь в renderHistory soft:
  - завершённые НЕисторические пузыри (live agent/user без активного ctx) не сносятся, если их
    видимый текст совпал с пузырём свежей истории: тот же DOM-узел переиспользуется
    (`histTextKey` игнорирует чипы/точки; `syncBubbleNode` копирует класс/атрибуты/innerHTML),
    получает data-hist=1; дубль из newHist выбрасывается. Никакой подмены узла/вспышки.
  - если oldMid/newMid той же длины и той же роли (agent/user) — узлы обновляются на месте
    через syncBubbleNode + `histAnimSettle` (WAAPI opacity .62→1, 220 мс), а не remove/insert.
  - новые пузыри вставляются с `histAnimEnter` (WAAPI opacity 0→1 + translateY 6px→0, 260 мс),
    кроме boot/older; классы не добавляются, outerHTML остаётся как у нового узла (следующий
    diff не считает их изменёнными). prefers-reduced-motion уважается.
  - типизация во время ввода по-прежнему откладывает silent-рендер (v135) — под курсором
    ничего не меняется; после ввода/если не печатаешь изменения приходят плавно.
- Тест 70: завершённый живой пузырь остаётся тем же DOM-узлом после silent-перечитки (data-hist=1,
  без дублей), затем новое сообщение появляется с вызовом WAAPI animate, а ранее усыновлённый
  пузырь остаётся на месте. 413 ok / 0 fail.


## v: 137: убрана заморозка обновлений на время набора; плавное дописывание вместо неё

- Владелец: не нужно правило «пока печатаешь — тихие обновления не трогают ленту». Нужно:
  если информация дописалась — она плавно добавляется, если не изменилась — вообще ничего
  не происходит (без морганий/перерисовок).
- Убран `deferSilentRenderWhileTyping`/`typingRenderT` из loadSessionNow: silent-история
  применяется сразу, даже если в поле есть текст. Если данные те же — histSig не пускает
  render, DOM/анимации не трогаются.
- Плавность: `histAnimEnter` теперь анимирует и высоту (0 → измеренная высота, overflow hidden)
  + opacity/translateY, 260 мс, и подтягивает низ (follow каждые 40 мс, если S.stick);
  `histAnimSettle(el, oldH, newH)` для замены/усыновления анимирует opacity .62→1 и при
  изменении высоты height old→new (220 мс); усыновлённые пузыри тоже (все, не только первый).
- Тест 69 переписан: во время набора silent-обновление с новым ходом применяется сразу,
  старый пузырь остаётся тем же DOM-узлом, новый входит с анимацией, текст один раз;
  повторная перечитка с теми же данными (добавлена только скрытая tool-строка) не меняет
  DOM ни на узел и не запускает лишних анимаций. Тест 70 — переиспользование живого пузыря.
  415 ok / 0 fail.


## v: 138: «Новый чат» больше не создаёт пустую сессию — только при первой отправке

- По просьбе владельца (пустые сессии оставались в списке, если передумал): кнопка «Новый чат»/
  «＋» под списком/«Чат в проекте» только открывает пустое окно-черновик, БЕЗ POST
  /api/sessions и без session.create. Черновик не сохраняется при уходе в другой чат
  (передумал — и хорошо; loadSession(id) сбрасывает newChatCtx).
- `newChatCtx` хранит только контекст (projectId/body cwd); `newSession()` синхронно открывает
  окно, очищает log, ставит «Новый чат», не трогает сервер. Повторный «Новый чат» в уже пустом
  окне не затирает набранное.
- `send()` при пустом S.sessionId:
  - сразу показывает своё сообщение + живой пузырь с «печатает» (`makeSentTurn`), очищает поле;
  - только теперь POST /api/sessions (в WS-режиме — session.create с project_id/cwd);
  - после ответа подставляет id/сохранение/строку в списке (сразу для проекта), пишет
    snapAppend/localPendingUser и запускает прогон общим `launchRun` (вынесен из send);
  - если создание не удалось — убирает пузыри, возвращает текст/картинку в поле (если там
    пусто), возвращает newChatCtx для повтора; если пользователь уже ушёл в другой чат —
    не перехватывает экран, сессия создаётся и ход идёт в фоне.
  - если пользователь во время создания ушёл в другой чат: созданная сессия появляется в
    списке, ход продолжается detached; новый черновик не пострадал.
- Тест 42 переписан (клик «Новый чат» → session.create НЕ отправлен; первая отправка →
  session.create, сообщение и «печатает» видны сразу до ответа, затем id и prompt.submit);
  тесты 8, 17, 18 (проект) и 30 адаптированы: создание чата проверяется после первой отправки,
  а не по клику. 425 ok / 0 fail.


## v: 139: зелёная точка у открытого чата не залипает (самопрочтение, клик по текущей строке, повтор PATCH)

- Жалоба: у «Обзор изменений в INAV 10» (local-20cd2477…3a72c077) залипла зелёная точка;
  несколько раз «открыл-закрыл» — висит; пока писал сообщение — пропала.
- Лог ui-diag 21:51:15–21:51:29: 5 кликов по строке 3a72c077 шли как loadSession silent
  (чат уже был текущим) — ветка «уже открытый чат» не отмечала прочитанным; 21:52:39 обычное
  открытие, 21:53:36 send в 9b86e37c, 21:53:45 обычное открытие 3a72c077 → last_read_at
  обновился 21:53:45.9, unread=false. Значит точка снималась только при обычном открытии/когда
  PATCH реально доходил; при тихих кликах/сбое PATCH оставалась.
- Фикс:
  1) `refreshReadState` после обновления карты вызывает `ensureCurrentRead()`: если текущий
     чат реально виден (visibility visible, шторка закрыта), а сервер/local считают его
     непрочитанным — ставит unread:false. Открытый на экране чат не может висеть зелёным.
  2) `closeDrawer()` вызывает `ensureCurrentRead()` (закрыл список, читаешь чат — прочитано).
  3) Клик по строке уже открытого чата (ветка same-current в srowEl) теперь явно шлёт
     setSessionUnread(s.id,false,{force:true}) — раньше шла только silent-перечитка.
  4) `setSessionUnread`: при ошибке/не-ok PATCH до 3 попыток (0/600/1200 мс), только если
     желаемое состояние не изменилось; diag `kind:"unread"` {want, ok, n, status} и
     `kind:"readstate"` (смена unread текущего чата, last_read_at).
  5) После получения истории текущей сессии (markSeen) — ensureCurrentRead().
- Тест 54: перед имитацией фонового finishMark(false) для u1 уходим в u2 (иначе открытый u1
  справедливо сам прочитан). Новый тест 71: (a) unread:true пришёл для открытого чата —
  самопрочтение PATCH; (b) при открытой шторке точка видна, клик по текущей строке закрывает
  шторку и снимает точку; (c) первый PATCH 502 → повтор через 600 мс доходит. 431 ok / 0 fail.
- Напоминание: старые открытые страницы (до v134) на других устройствах могут слать
  unread:true и перетирать прочтение — перезагрузить все устройства до v139.


## v: 140: тихий возврат из фона без новых сообщений — без анимаций и без скролла

- Лог 22:06:46 (vis hidden) → 22:08:51 (vis visible), сессия 9b86e37c:
  `loadSession silent forceResume:true`, затем soft-render `old 11 → newer 13, plus 2, minus 0,
  wasAtBottom:true, why:"silent"` и `follow` на конце. В БД за 22:06:46–22:08:51 новых
  сообщений нет (последнее видимое 104175 в 22:02:06) — +2 это старая догрузка/разница
  кэша после переключения, а не новый контент. Клиент принял это за изменения: вставил
  два пузыря с histAnimEnter и подтянул скролл → «моргание/прыжок» на пустом месте.
- Фикс:
  - `hiddenBase` теперь хранит `at` (время ухода в фон). visibility-visible передаёт
    `wakeAt` в loadSession silent.
  - В loadSessionNow после загрузки истории: если `wakeAt` и ни одно видимое сообщение
    (user/assistant с непустым content) не имеет timestamp > wakeAt + 0.5 с — это НЕ новые
    данные. `quietWake=true`: renderHistory с `quiet` (без histAnimEnter/histAnimSettle,
    без settle-скролла), в конце loadSessionNow `follow()` тоже не зовётся при quietWake.
  - Если новое сообщение реально пришло пока скрыто (timestamp после ухода) — quietWake=false,
    прежнее плавное появление/анимация сохраняются.
  - diag render теперь пишет `wakeQuiet` и `added` (первые 48 символов новых пузырей) —
    в следующий раз будет видно, что именно подтянулось.
- Тест 72: уход в фон → догрузились 2 старые строки (timestamp 1002/1003) → на возврате
  DOM обновился, но 0 анимаций и 0 изменений scrollTop; затем новое сообщение с timestamp
  после ухода → появилось с анимацией. 436 ok / 0 fail.


## v: 141: разобрали «старую разницу истории» после сна — окно запроса ползло; старую историю не анимируем и не скроллим

- Владелец попросил разобраться без костыля «помнить время ухода в фон» (v140). Причина
  ложных изменений оказалась в окне загрузки истории:
  `pageSize = Math.max(HIST_PAGE, histMsgs.length)` (и такой же `lim` в prefetchHistCache).
  histMsgs после merge со снимком/кэшем содержит больше строк, чем последнее окно, поэтому
  следующий запрос просил больше (120→122→…), догружал ещё чуть более старые строки,
  histMsgs снова росло. На одном из возвратов окно наконец захватило две старые
  assistant/tool-группы — soft-diff принял их за новые пузыри (это не новые сообщения:
  в БД между 22:06:46 и 22:08:51 записей нет; последнее видимое 104175 в 22:02:06).
- И вставка была НЕ в хвост: старые строки вставлялись выше/в середину уже показанной
  истории, но renderHistory:
  - запускал histAnimEnter на любые newMid (анимация невидимого/старого контента);
  - в settle при wasAtBottom (S.stick=true) делал scrollTop=scrollHeight, а конец
    loadSessionNow ещё раз звал follow() — отсюда «моргание всем экраном» и прыжок вниз.
- Фикс (без wakeAt/quietWake — они откатаны):
  1) окно истории ФИКСИРОВАННОЕ: pageSize=HIST_OPEN(100) в loadSessionNow и prefetchHistCache;
     merge со старым кэшем сохраняет загруженные страницы, но запрос не растёт от histMsgs.length;
  2) renderHistory в soft-diff: `tailOnly = p + oldMid.length >= O.length`.
     - если изменение не в хвосте (вставка/правка старой истории выше): новые узлы не
       анимируются, а scrollTop сохраняется по дельте высоты: `prevScrollTop + (newH - oldH)`
       (позиция читаемого не сдвигается; если был внизу — остаётся внизу);
     - только хвостовые новые сообщения получают histAnimEnter/слежение вниз;
     - renderHistory возвращает preservedView; loadSessionNow в этом случае НЕ вызывает follow();
  3) diag render по-прежнему пишет `why`, `added` (сниппеты) — видно, что именно пришло.
- Тест 72 переписан под корень: старое сообщение с меньшим id/timestamp подгружается выше —
  старые узлы те же, анимаций 0, scrollTop не меняется, повторные silent-перечитки шлют
  только limit=100 и не плодят пузыри; новое сообщение в хвост — с анимацией. 440 ok / 0 fail.


## v: 142–143: ответ, сгенерированный пока приложение скрыто, снова раскрывается кусками (и анимация не затирается)

- Лог 22:51:31 hidden → ответ 104402 записан 22:54:48 → 22:55:17 visible (iPhone, v141):
  loadSession silent forceResume, wsReady; 22:55:18 soft render почему-то `old 4 → newer 4,
  plus 0 minus 0, changed:true` (это sync/морф живого пузыря, не история), затем ещё
  loadSession. Диагностики reveal тогда не было.
- Причина (воспроизведена тестом 73 на точной последовательности): финальный текст
  подтягивается в живой пузырь из истории/wsSync, `revealFinal`/`revealLivePart` успевает
  разбить его на `.rw`; но затем приходят запоздалые replay-события потока
  (`message.delta`/`message.complete`) и/или `liveFinalPaint` — `paintText(..., final)`
  безусловно делает `el.innerHTML = md(text)` и **затирает .rw/revealHost**. Пользователь
  видит обычную анимацию пузыря/текста, а не построчное раскрытие. Плюс при активном ctx
  (без liveDonePart) старый `revealLastHistoryFinal` мог раскрывать предыдущий пузырь истории,
  пока финальный ещё спрятан в живом.
- Фикс:
  1) `revealFinal`: если live ctx активен, а liveDonePart ещё нет — не трогаем старую
     историю, вооружаем `lc._revealFinalOnDone=true` (+diag reveal armed); когда финал
     приходит, `maybeRevealFinalOnFinish(ctx)` (в wsForeignFinish и send finally) раскрывает
     последнюю done-текстовую часть живого пузыря.
  2) `noteTextDone`: при `ctx._revealFinalOnDone` помечает `_pendingReveal` даже если видно.
  3) `revealLivePart`: если `_revealed`, но `.rw` реально нет (затёрли) — раскрывает заново;
     diag `reveal` part/live/history (chars, rw).
  4) `paintText(final)`: если тот же финальный текст (`el._finalKey`, trim) уже в
     `.revealHost` с `.rw` — повторный paint (replay/complete/liveFinalPaint) НЕ перезаписывает
     innerHTML, анимация сохраняется.
  5) В wsForeignFinish после показанного `.rw` отложенная (1.2с) перечитка истории не
     запускается (`ctx._revealFinalShown`), чтобы adoption/sync не снёс spans.
- Тест 73: активный ход на момент ухода в фон; финал записан в БД пока скрыто; на возврате
  .rw>=2 и revealHost; затем приходят replay delta/complete + фоновая перечитка — .rw и
  revealHost сохраняются, текст один раз. 445 ok / 0 fail.


## v: 144: живой стрим снова гладкий — plain-текст каждую дельту, markdown один раз на финише

- Симптом: финальный ответ в лайве появлялся «кривенько»/рывками. Причина — v131
  (сохранён в v132): `paintText(...false)` рисовал `innerHTML = md(...)` не чаще раза
  в 400 мс (`STREAM_MD_MS`), поэтому между кадрами текст стоял, потом прыгал целиком,
  а частичный markdown перестраивал вёрстку на каждом кадре.
- Фикс: во время стрима снова обычный текст (`el.textContent`, но при дописывании
  обновляется `nodeValue` уже существующего единственного текстового узла — без
  пересоздания DOM); каждая дельта видна сразу. `md()` один раз в `final`.
- Тест 33 переписан: в стриме plain без `<strong>`, вторая дельта видна сразу, тот же
  текстовый узел, на финише markdown (`<strong>`), класс `streaming` снят. 447 ok.


## v: 145: markdown в лайве остаётся, но обновляется морфом (плавно, без перерисовки всего блока)

- v144 (plain-текст + markdown на финише) откатывал нужную пользователю живую разметку.
  Задача: markdown виден во время стрима, но не прыгает кусками каждые 400 мс.
- `paintText` теперь парсит markdown в `<template>` и делает morph (`mdMorphChildren`)
  в уже показанный DOM:
  * неизменные абзацы/inline-узлы переиспользуются (тот же DOM-узел);
  * новый суффикс текста дописывается в `span.md-new` (fade `mdFade .16s`);
  * новый элемент разметки (`<strong>`, `<li>`, `<p>`, `<pre>` и т.п.) вставляется с
    `md-in` (`mdIn .22s`: opacity + 2px translate);
  * `**жир` → `<strong>жир</strong>`: заменяется только этот кусок, остальное остаётся;
  * финал (`final=true`) делает тот же morph с `animateNew=false` — не перерисовывает
    DOM и не запускает анимации заново; guard для `.rw`/reveal сохранён;
  * длина ≤7 КБ — morph на каждую дельту (delay 0); >7/14/30 КБ — адаптивно 85/150/280 мс.
- CSS: `@keyframes mdFade/mdIn`, `.md-new`, `.md-in`, reduced-motion отключает.
- Тест 33 переписан: markdown strong уже во время стрима; следующая дельта сразу и
  в `.md-new`; те же p/strong узлы; `**жир**` созревает в strong с md-in; финал сохраняет
  узлы и снимает streaming. 449 ok.


## v: 146: тулколы, пришедшие пока приложение скрыто, появляются по очереди на возврате

- Лог v143 (00:29:06 hidden → 00:31:38 visible; tool calls 00:29:42–00:30:59): на возврате
  поток догоняет пачку tool.start; в v143 чипы создавались либо в фоне с `.fresh`
  (анимация сгорала, а `calmAnimations` при reattach ставил animation:none), либо все
  сразу с одинаковой задержкой 0 — визуально «без анимации». Отдельного pending для
  тулчипов, в отличие от текста, не было.
- v146:
  * `tool.started` при `!textPartInView(ctx)` (скрыто/пузырь не на экране) создаёт чип без
    fresh и `tp._pendingChipReveal=true`; `flushPendingReveals` вызывает `revealPendingChips`
    и показывает их на возврате по очереди (animationDelay 0,70,140…мс);
  * для пачки догонов/быстрых тулколов на виду `queueChipFresh` даёт ступеньки 70 мс
    (одиночный — 0 мс), `applyChipFresh` сбрасывает animation/перезапускает fresh;
  * `wsSyncCtxChips` новые чипы при невидимом пузыре тоже помечает pending вместо fresh;
  * diag `kind:"reveal", action:"chips", n` при возврате pending-чипов.
- Тест 74: 2 tool.start пока скрыто → возврат → 2 чипа fresh с задержками 0/70 и не
  `animation:none`; видимая пачка тоже 0/70; detached→pending без fresh→flush→fresh.
  459 ok.


## v: 147: вложения через WS — картинки (нативные форматы) и любые файлы через плюс

- Гейтвей по WS умеет: `image.attach_bytes` (PNG/JPEG/GIF/WebP до 25 МБ, стейджится к
  следующему `prompt.submit`) и `file.attach` (`data_url`/`path`/`name` → `ref_text`
  `@file:...`, который дописывается к тексту). Раньше hermes-lite в WS-режиме картинку
  просто выбрасывал с тостом, файлы не поддерживал.
- v147:
  * `#file` без `accept="image/*"` — плюс открывает выбор любого файла (Mac/мобильные);
    drag&drop тоже любые файлы;
  * `pending` — объект `{kind:"image"|"file", name, mime, size, dataUrl}`; превью фото
    или плашка 📎 имя·размер; в живом user-пузыре фото или плашка файла;
  * нативные PNG/JPEG/GIF/WebP до 20 МБ идут **исходными байтами** (без canvas/JPEG:
    сохраняются качество, альфа PNG и анимация GIF); HEIC/BMP/TIFF или >20 МБ уходят
    через canvas в JPEG 1568 px (гейтвей не принимает HEIC, а огромный base64 по WS
    тяжёлый); SVG и прочие файлы — через `file.attach`; лимит 25 МБ;
  * `wsApi('/v1/runs')` перед `prompt.submit`: image → `image.attach_bytes`
    (`content_base64`, `filename`, `ext`), file → `file.attach` + `ref_text` к тексту;
    старый путь image_url в input тоже стейджится;
  * `steer` с вложением просит отправить после ответа (не теряет вложение).
- Тест 75: PNG остаётся PNG (dataUrl, байты в attach), превью/пузырь, prompt.submit
  без старого тоста; doc.txt → file.attach + `@file:doc.txt` в тексте, плашка файла.
  471 ok.


## v: 150–151: моргание и задвоение своего сообщения при возврате в кэшированный чат

- Лог Mac v148: чат `aa53154b` 17:26:05 cache render 5 → 17:26:13 open render 5 plus1/minus1
  (histAnimSettle fade); 17:26:45 cache render 8 → 17:26:50 open render 7 minus1 + reveal chips.
  Причина: на возврате сначала рисуется кэш (histCache/snapshot с локальным optimistic
  сообщением/старой компоновкой), затем сеть приносит свежую историю и soft-diff
  подменяет/удаляет пузырь с fade = моргание; local+серверный дубль своего сообщения
  мог остаться в кэше. Плюс steer-OOB с префиксом (`skill_manage ✓ ...`) не матчился
  с local-pending из-за `startsWith` и мог задваиваться.
- Фикс:
  * renderHistory схлопывает подряд идущие user-пузыри с одинаковым нормализованным
    текстом, если один из них `local-` (optimistic + сервер — один пузырь);
  * cache branch прогоняет `cached.msgs` через `mergeLocalPendingUsers` до отрисовки;
  * `matchesDb` дополнительно ищет вхождение длинного текста (>=16) — OOB-steer
    с добавленным префиксом чипа матчится со своим local-pending;
  * `cachePaintAt`: если сеть пришла в течение 2.2 с после кэша (`why:"open"`),
    soft-diff применяет отличия без `histAnimSettle`/`histAnimEnter` (не мигает fade).
- Тест 78; полный прогон 488 ok, fail 0 (вместе с параллельными правками v148–151:
  стоп-кнопка/generation, чипы tool_call/skill_manage/др.).


## v: 152: ответ пришёл, пока приложение закрыто — зелёная точка не гаснет на возврате

- Лог: чат `f1514b3a` (BMW, «Совместимость рестовой панели…»), отправка 17:55:07, приложение скрыто
  17:55:34, финальный ответ записан 17:56:55, возврат 18:01:31. В момент возврата старый
  `visibilitychange` сразу делал `setSessionUnread(S.sessionId,false,{force:true})`
  (diag `unread want:false`) и `ensureCurrentRead`/`applyBusySet` тоже могли погасить unread —
  PATCH unread:false стирал серверную точку до того, как её успевали увидеть в списке.
- Фикс:
  * в `visibilitychange` запоминаем `hiddenBase` (старый `assistantFinalKey`); перед возвратом
    ставим sid в `RESUME_UNREAD_HOLD`; после `loadSession` сравниваем новый
    `assistantFinalKey(histMsgs)` со старым: если финал изменился — sid попадает в
    `RESUME_UNREAD_KEEP`, unread не гасим, вызываем `refreshReadState()` (точка в списке);
    если финал не менялся — как раньше `setSessionUnread(false)`;
  * `ensureCurrentRead`, `applyBusySet` (busy→idle на текущем чате), `finishMark(watched)`
    пропускают auto-read для `RESUME_UNREAD_HOLD/KEEP`;
  * явное действие снимает keep и гасит unread как раньше: hardOpen (`loadSession` не silent),
    клик по строке уже открытого чата, отправка сообщения (`clearResumeUnreadKeep`).
- Тест 79: финал пришёл в фоне → возврат не шлёт unread:false, `dotClass` = `dot done`,
  при переходе в другой чат точка ещё горит, при явном открытии чата гаснет. 493 ok.


## v: 153: открыл чат из списка впервые после нового финала — раскрывать .rw

- Лог v148: `9b86e37c → f1514b3a` 18:14:05: `render why:cache old0 newer3`, затем
  `render why:open old3 newer4 plus1` без `reveal` — финальный ответ (106150, 18:07:51)
  пришёл, пока приложение было скрыто/в другом чате, и при открытии чата из списка
  просто появился на месте. `revealFinal` работал только на `visibilitychange` текущего
  чата и не вызывался при `hardOpen`; плюс при активном ctx `liveHidesRow` скрывал
  строку финала, и `revealLastHistoryFinal()` не находил target.
- Фикс:
  * `hl_final_seen` (localStorage, sid → id последнего увиденного финала), helpers
    `finalSeenKey`/`markFinalSeen`;
  * `maybeRevealUnseenFinal(id)`: при `hardOpen` (открытие/переключение чата из списка,
    не при первичной загрузке `booting`) если ключ финала изменился с виденного и
    чат виден (шторка закрыта), а живой ctx не идёт — `revealLastHistoryFinal()` и
    `markFinalSeen`; повторное открытие того же финала — без анимации;
  * при `booting` старый финал только помечается виденным (не анимируем на каждой
    загрузке страницы и не ломаем DOM-дифф старых пузырей);
  * в `revealFinal`-ветке (`visibilitychange`) при раскрытии финала отмечаем
    `markFinalSeen`; `_revealFinalKey` нужен для `maybeRevealFinalOnFinish`;
  * `revealLastHistoryFinal` больше не добавляет `.revealHost` history-пузырю
    (это ломало soft-diff при последующей тихой перечитке — старые узлы пересобирались).
- Тест 80: переключение на чат с новым финалом → `.rw > 0`, ключ помечен, повторно
  `.rw === 0`. Полный прогон 498 ok.

## v: 155: кэш готового markdown и разбора чипов

- Замер Chromium: `md()` (marked+safeHTML) 5 КБ = ~25 мс, 36 КБ = ~200 мс; полный рендер
  истории 20×5 КБ = ~390 мс. Кэш `histCache` хранил сырые сообщения, поэтому каждый
  возврат в чат заново парсил и санитизировал весь markdown.
- `mdCached(text)` — LRU (400 записей / 1.5М символов); используется в `addTextPart`
  истории, user-пузырях `send/steer` и в `mdRender` при `animateNew=false` (финал).
  Живой стрим в кэш не попадает. `chipsFromHistory` кэширует разбор `tool_calls`
  (`_chipsBaseKey`: id+timestamp+id/имя/сырые args; ok — по `tool_call_id`+началу ответа).
- Тест 81: возврат в чат из кэша — 0 вызовов `marked.parse`; markdown и чипы на месте. 507 ok.

## v: 156: soft-diff истории по каноническому ключу вместо outerHTML

- `.rw`-спаны раскрытия и открытый пользователем `<details>` меняли `outerHTML`, и
  следующий тихий рендер считал пузырь изменённым: `syncBubbleNode` затирал спаны
  (обрыв анимации/мигание) либо хвост пересоздавался с `histAnimEnter` (пузырь
  сворачивался-вырастал).
- `histBubbleKey(el)` = роль/steer + `_srcText` текстовых частей + `innerHTML` tools-бокса;
  `newHist` получает `_hk`, `same()` сравнивает `histKeyOf`; `syncBubbleNode` копирует
  `_hk`; morph-ветка синкает только отличающиеся пузыри.
- Тесты 82 (раскрытый финал сохраняет тот же узел и `.rw` после добавления сообщений) и
  83 (открытый `<details>` остаётся тем же узлом и открытым). 517 ok.

## v: 157: живой ответ — markdown один раз в конце, с красивым раскрытием

- Владелец пересмотрел правило v145: живой markdown по дельтам больше не нужен; важнее
  «красиво показать готовый ответ». `streamEvents` копит дельты в `ctx.pendText` — во
  время генерации в пузыре только чипы и «печатает» (точки видны всё время хода).
- Закрытый сегмент (null-граница `message.delta`, `message.interim`, `tool.started`)
  рисуется один раз через `liveShowTextPart` (markdown из `mdCached` + `.fresh`).
- Терминальное событие: `liveShowTextPart(finalText, {final:true})` — финальный output
  рисуется один раз и раскрывается кусками `.rw`; короткий текст (<40 символов/<8 слов)
  получает `.fresh`. Недописанные дельты заменяет output; отмена без output не
  анимирует старый комментарий. Дедуп с последней text-частью — без дублей при replay.
- `liveFinalSeenText` (sid→нормализованный текст): финал, показанный в лайве, при
  возврате/переоткрытии не раскрывается `.rw` второй раз (`maybeRevealUnseenFinal`
  и `revealFinal` помечают его виденным). Вне экрана — `_pendingReveal` → раскрытие
  при возврате как раньше.
- `liveFinalPaint` при обрыве без терминала показывает `pendText`; `paintText` final
  берёт html из `mdCached`.
- Тесты 84 (на дельтах 0 парсингов и текст скрыт; финал — markdown один раз + `.rw`),
  85 (финал из лайва не раскрывается повторно), обновлены 6/20/23/25/28/37/44. 543 ok.

## v: 158: снимок localStorage без лишних записей + мелочи рендера

- Снимок `hl_hist_v1` раньше синхронно парсился/сериализовался целиком на каждый тихий
  `loadSession` и на отправку (до мегабайт, на телефоне — фризы и риск квоты).
- Теперь разобранный блоб живёт в памяти (`_snapBlob`), подпись `_snapSig`
  (длина:firstId:lastId:ts:Σсимволов) отсекает запись, когда данные те же; `saveSnap`
  при реальном изменении пишет сразу одним stringify (`_snapFlush`), `snapAppend`
  (отправка/steer) — отложенно 120 мс; на `pagehide`/уходе в фон `_snapFlush`.
  Бюджет: ≤3 сессии, суммарно ~700К символов (`_snapTrim` режет старые сообщения/сессии),
  в `snapCompact` assistant ≤8000, user ≤4000.
- `sigOf` теперь с хэшем содержимого (роль/id/ts/display_kind/tool_call_id/args/текст):
  правка текста при тех же id не оставляет старый текст на экране.
- `loadAgainOpts`: повторный заход во время фоновой загрузки сохраняет `opts`.
- `updateSendButton` не пересоздаёт иконку/title без смены состояния; `animateBubbleGrowth`
  слушает `transitionend` только от самого пузыря; `sseFromRun` ищет первый непрочитанный
  кадр двоичным поиском вместо фильтра всего массива на каждом пробуждении.
- Тесты 86 (снимок не переписывается без изменений, `snapAppend` отложен, размеры
  ограничены) и 87 (правка текста при том же id применяется тихой перечиткой). 551 ok.

## v: 159: мелкие правки рендера (скролл/замеры/calmAnimations/статус чипов)

- `follow()` батчится в один `requestAnimationFrame` на кадр (несколько вызовов за тик —
  дельты/рост/анимации — не читают `scrollHeight` и не пишут `scrollTop` каждый раз).
- `keepBottomDuring(ms)` — один общий rAF-цикл для удержания низа на время анимаций
  роста/въезда (в `animateBubbleGrowth`, `histAnimEnter`) вместо `setInterval` на каждый
  пузырь.
- `renderHistory`: сначала вставляются все новые пузыри и удаляются старые, затем высоты
  новых меряются одним проходом (`histAnimEnter(el, quiet, preH)`) — без чередования
  записи/чтения layout на каждом узле.
- `bubble()` больше не делает побочный `scrollBottom` (вызывающие и так ставят низ);
  `suppressScroll` удалён.
- `calmAnimations` снимает inline `style.animation`/`animationDelay` (раньше навсегда
  оставляло `animation:none`, и будущие `.fresh` на узле молча не играли).
- `histSigFor` добавляет хэш tool-строк последнего хода: смена результата инструмента
  (error→ok) обновляет ✓/✗ в чипе при тихой перечитке (тест 88).
- `histTextKey` для новых пузырей считается один раз (`Map`) в цикле усыновления.
- Тест 55 обновлён (inline animation пуст). 554 ok.## v: 160: чипы в фоне/истории без «мигнул и перерисовался», протухший resume без пустого пузыря

- Симптом: при возврате во вкладку/чат в живом пузыре уже видны 3 тулкола, затем они
  «моргают» и плавно появляются заново. Причина: пока вкладка скрыта/чат detached, чипы
  создавались без `fresh` (видны сразу), а `flushPendingReveals` на возврате навешивал
  `fresh` (анимация начинается с opacity:0) → скачок в невидимость и повторное появление.
  Фикс: отложенные чипы получают класс `.pend{opacity:0}` (в `streamEvents` tool.started,
  в `wsSyncCtxChips` новых чипах и fallback-пересборке); `applyChipFresh` снимает `pend`
  и вешает `fresh`; `revealPendingChips` ловит и `_pendingChipReveal`, и `.pend`.
- `wsSyncCtxChips` переносит `_pendingChipReveal` с live-части на merged-дубль (`pp.t==="tool"`):
  иначе после слияния с историей флаг терялся, а `.pend`-чип оставался скрытым.
- Отложенные чипы проявляются сразу, без ожидания REST: `revealPendingChips` на раннем
  reattach живого пузыря в hardOpen, в `wsForeignRun` после append (`flushPendingReveals`),
  и в `visibilitychange` (visible) для текущего ctx.
- История: `revealLastHistoryFinal` после `.rw` финала вызывает `revealHistoryChips(el)` —
  чипы последнего хода (пришли, пока чат был закрыт) получают `fresh` с задержками 0/70/140…
  (diag `reveal/history_chips`). `histBubbleKey` теперь сравнивает tools-бокс по тексту
  чипов (`textContent`), а не `innerHTML`: классы `fresh`/`pend` больше не делают пузырь
  «изменённым» и soft-diff не сбрасывает анимацию (тест 89).
- Протухший `WST.resumeInfo` (`running:true` остался с момента, когда чат смотрели, а ход
  уже закончился, пока было закрыто приложение/другой чат) давал пустой пузырь с точками
  на ~1 с и пропуск кэша истории. Введён `WST.resumeAt` + `knownRunFresh(sid)` (15 с,
  продлевается принятыми событиями хода; `wsSub` кладёт время, `wsDown` чистит): им
  пользуются `showPendingTyping`, `waitLive`, `applyBusySet` (pendingTyping), выбор
  `rinfo` в `loadSessionNow` и кэш-ветка `wsSub`. `waitLive` дополнительно не считает
  «в работе» только что финишировавший у нас ход (`S.finishedAt` < BUSY_SUPPRESS_MS).
  `runFinish`/`wsForeignFinish`/`session.info running:false` сбрасывают `running=false`.
  Тест 90 (протухший resume не показывает placeholder, ответ раскрывается `.rw`).
- Тест 74 дополнен проверкой `.pend` (скрыт в фоне, снят после проявления). 563 ok.
## v: 161: реальный Chrome (Mac) и три найденных им бага возврата/фона

Проверка шла в настоящем Chrome 159 на Mac через CDP-мост (изолированный browser
context, только свои тестовые сессии; см. skill hermes-lite-web-client →
references/real-browser-ui-testing.md). Что нашёл живой браузер:

- **Чат, созданный отправкой, не попадал в histCache.** Пока он был текущим, всё видел
  живой пузырь; при уходе в другой чат и финише в фоне `prefetchHistCache` выходил сразу
  (`!histCache.has(id)`), и возврат давал ~0.4 с пустого экрана с `.pbar`, потом историю.
  Фикс: `prefetchHistCache(id, force)` умеет грузить без старого кэша; `launchRun` в ветке
  `sid !== S.sessionId` ставит `S.finishedAt` и зовёт `prefetchHistCache(sid, true)`
  (аналогично `wsForeignFinish` для чужих ходов). Возврат показывает кэш на первом кадре.
- **`loadSession(id, {silent:true})` для ТЕКУЩЕГО чата помечал живой ctx `detached=true`.**
  На время REST (0.3–0.5 с) пришедшие тулколы/финал считались «не на экране»: чипы
  получали `.pend`/`_pendingChipReveal`, финал — `_pendingReveal`, а в конце REST
  проявлялись с анимацией — и на возврате из вкладки/фона выглядело как «показались,
  моргнули и плавно загрузились». Фикс: `if (same && !same.done && !silent) same.detached = true;`
  — silent-перечитка текущий пузырь не отцепляет; события хода сразу анимируются.
- **Кэш с ещё не виденным финалом показывал текст сразу, а через ~0.3 с после REST он
  заворачивался в `.rw` (opacity:0) → мигание.** Теперь в hardOpen после рендера кэша
  (до первого кадра) вызывается `maybeRevealUnseenFinal(id)`: финал из кэша раскрывается
  сразу с `revealHistoryChips`, а конец `loadSessionNow` видит его уже помеченным.
- **`syncBubbleNode` затирал идущее `.rw`-раскрытие живого пузыря**, когда тот же ответ
  приходил из истории (усыновление live-пузыря / soft-diff): спаны исчезали на середине,
  текст резко становился видимым (реальный кадр: rw 6 → rw 0 через ~100 мс после старта).
  Фикс: если в `oldN` есть `.revealHost/.rw` и видимое содержимое (текст + чипы) совпадает
  с `newN` — не трогать innerHTML, только класс/`_hk`. Тест 93.

Замеры в реальном Chrome (Mac, 1280×800, изолированный контекст, свои тестовые сессии):
- переключение между закэшированными чатами: новая лента на кадре ~40 мс, пустых кадров
  0, `.pbar` не показывается; на возврате в чат, чей финал закончился в фоне: контент
  из кэша на ~39 мс, анимации чипа/`.rw` стартуют сразу (animationstart ~47–53 мс);
- возврат из скрытой вкладки в идущем ходе: чип сразу fresh (opacity 0→1 ~380 мс),
  финал раскрывается `.rw` (6 кусков, задержки 0/42/84… мс), анимация не обрывается
  (start 29–42 мс, все 6 кусков видны к ~275 мс); консольных ошибок нет;
- мобильная эмуляция 390×844: шторка, переход по строке (B за ~0.36 с), спотлайт-поиск
  («probe» → результаты за ~0.76 с), футер/композер не обрезаны.

Тесты 91 (force-префетч и раскрытие из кэша до REST), 92 (silent-перечитка не отцепляет
ctx; тулкол сразу fresh), 93 (syncBubbleNode не обрывает `.rw`). 576 ok.
## v: 162: старая история не «дописывается», равномерное раскрытие и порядок чипы → текст

- **Старые сессии при первом открытии анимировались как только что сгенерированные.**
  `maybeRevealUnseenFinal` раскрывал финал, если в `hl_final_seen` нет записи — а её нет
  у всех чатов, которые не открывали после v153 (и после очистки localStorage). Введена
  базовая отметка `hl_anim_since`: один раз ставится `Date.now()/1000` при запуске версии;
  для чата без записи анимируем только финал с `timestamp >= baseline - 5` (значит ответ
  появился уже после установки/запуска, пока сессия была не на экране). Старый финал
  молча помечается виденным (`markFinalSeen`) и показывается сразу. `hl_final_text`
  (sid→нормализованный текст) переносит «этот финал уже показан в лайве» между
  перезагрузками: `markLiveFinalShown` сохраняет, на старте карта поднимается.
- **Раскрытие текста было неравномерным / хвост «выскакивал» разом.** `revealDoneText`
  считал задержку `idx * tick` с потолком 900 мс по числу кусков; при разметке с кучей
  inline-узлов кусков больше плановых, и хвост получал одинаковые 900 мс. Теперь задержка
  каждого куска — пропорционально числу уже пройденных слов (`span = min(650, max(150,
  words*18))`, `perChunk = max(2, ceil(words/24))`, frac = wordStart/words): равномерно
  сверху вниз, без потолка и коллизий, независимо от разбиения на DOM-узлы.
- **Чипы и финальный текст анимировались одновременно.** Введён порядок сверху вниз:
  `chipWaveDelay(i,n)` (шаг 70 мс, общий размах пачки ≤400 мс, минимум 8 мс) +
  `chipWaveTailMs(n) = последний delay + 380 (chipIn) + 40 (пауза)`.
  `revealHistoryChips` возвращает tail, `revealLastHistoryFinal` передаёт его в
  `revealDoneText`; `flushPendingReveals` — base из `revealPendingChips` в `revealLivePart`;
  `revealLivePart` добавляет `chipRevealTailMs(ctx)` (ещё анимирующиеся `.chip.fresh`
  этого пузыря); `wsSyncCtxChips` для новой готовой текстовой части берёт максимум из
  `el.style.animationDelay` и `chipRevealTailMs(ctx)`.
- Тесты: 89 дополнен `rwDelays` (текст стартует после чипов), 82/89/90/91 — свежие
  timestamp'ы для «невиденного» финала; новые 94 (старая сессия без записи: `.rw=0`,
  `fresh=0`, seen помечен) и 95 (равномерность на 40 inline-узлах: max delay ≤650,
  нет пачки на максимуме; `revealLivePart` стартует `.rw` ≥400 мс после чипа). 585 ok.
- Проверено в реальном Chrome v162 (Mac CDP): старый чат K (baseline новый) открывается
  без единого animationstart (chips fresh=0, rw=0), финал помечен виденным; с baseline=1
  (имитация права на анимацию) chip fresh 0 мс, `.rw` стартует через 417 мс, задержки
  420/456/492/528/564/600 мс (шаг 36 мс) — ровно и после чипа.
## v: 163: вернуть «пузыри со своих сторон» при открытии/переключении чата

- Владелец заметил: раньше при открытии чата сообщения появлялись «с боков (с разных)», а
  теперь вся лента появляется разом. Это была старая CSS-анимация `.msg`: `pop` с
  `transform-origin:0 100%` (агент — растёт из левого-нижнего угла) и `sendPop` для
  `.msg.user` с `transform-origin:100% 100%` (пользователь — из правого-нижнего). В v120
  её сделали одноразовой `.msg.pop` только для живых пузырей, а полная сборка истории
  создаёт пузыри во фрагменте без `.pop` (плюс `#log.bulk`), поэтому переключение чатов
  показывало только общий `log.animate` (fade+translateY) или вообще без анимации для
  кэша.
- Возвращено точечно: `popHistoryBubbles(newHist)` в полной ветке `renderHistory` —
  только при осознанном открытии/переключении (`!booting && (animate || why === "cache")`),
  каждому пузырю истории добавляется `.pop` (origin/длительности как раньше: агент слева,
  юзер справа), класс снимается по `animationend`/700 мс (одноразовый, при возврате не
  переигрывается). Boot, фоновые/silent и soft-diff обновления не трогаются
  (`histMotionOk` / prefers-reduced-motion уважается). Тест 96 (boot без pop; открытие
  uncached — pop у user+agent с разным origin, снятие класса; возврат в кэш — снова pop).
- Реальный Chrome v163: открытие чата K — оба пузыря `animationstart` одновременно
  (`pop`), origin user `706px 69px` (справа-снизу), agent `0px 75px` (слева-снизу), через
  ~0.2 с классы `.pop` сняты (`left pop=0`). 591 ok.
- Пояснение по `hl_anim_since`: `hl_final_seen`/`hl_final_text` — это localStorage
  клиента, не сервер; на сервере только unread/`last_read_at` (факт «есть непрочитанное»,
  без id/текста финала). Поэтому «проставить всем сессиям уже виденные» на сервере нечем
  без отдельной таблицы/эндпоинта; `hl_anim_since` — минимальная одноразовая отметка,
  чтобы старые чаты не анимировались даже на новом устройстве/после очистки хранилища.
## v: 164: pop пузырей только для ленты, загруженной с сервера (кэш — мгновенно, без анимаций)

- Уточнение владельца: с кэша чат должен показываться мгновенно и без анимаций; pop нужен
  только когда лента подтягивается с сервера (обычно сначала пусто, потом пузыри красиво
  появляются). В `renderHistory` условие `popHistoryBubbles` сужено до `!booting && animate`
  (убран `why === "cache"`): cache-ветка hardOpen (animate=false) ничего не анимирует,
  серверная полная сборка (hardOpen && !booting) — пузыри pop, как раньше.
- `log.animate` (вся лента чуть поднимается снизу вверх: translateY(7px)→0, 400 мс) был
  в клиенте изначально (базовая версия) и срабатывает только для полной серверной сборки
  (`animate && !soft && !liveKept && !hadAnyMsg`), вместе с пузырями. Так что лёгкий
  подъём ленты при серверной загрузке — не новый эффект; с кэша его нет.
- Реальный Chrome v164: cold-open чата K с сервера — 2 пузыря pop (origin user `706px…`
  справа, agent `0px…` слева), `log.getAnimations()` = 1 (тот самый подъём ленты);
  переключение назад в кэшированный B — контент через 0.007 с, pop=0, animationstart=0,
  `log.getAnimations()`=0. Тест 96 обновлён (кэш без pop). 591 ok.
## v: 165: анимации списка сессий (появление, переименование, удаление)

- `renderSessions`/`renderProjectRows` больше не пересобирают список (`box.innerHTML=""`),
  а рисуют дифом по `data-sid` (`paintRowList`): существующие строки — тот же DOM-узел,
  меняется только название/метка проекта/точка. Первый показ вида (`box._paintedView`) и
  `booting` — без анимаций (как кэш ленты).
- Новая строка: `rowEnterAnim` — WAAPI 380 мс `cubic-bezier(.22,.85,.25,1)`, height 0→
  измеренная, padding/margin 0→штатные, opacity 0→1 + translateY 6px→0 (overflow hidden).
- Переименование в существующей плашке: `.t > .tl` (новый span с собственным ellipsis) —
  старый текст уезжает вверх/тает 150 мс (`fill:forwards`, затем cancel), новый въезжает
  снизу 260 мс. Строка и span не пересоздаются; при повторной смене старая анимация
  отменяется (`_swapSeq`), страховочный таймер 600 мс ставит финальный текст.
- Удаление: строка получает `.leaving` + `pointer-events:none`, `startRowLeave` схлопывает
  height/padding/opacity 300 мс, по `finished` (или таймеру 650 мс) удаляется; если строка
  вернулась до конца — `reviveRow` отменяет анимацию и переиспользует узел.
- Гонка «строка исчезла и вернулась»: `fetchSessions` в WS-режиме отдаёт кэш `fullRows`
  возрастом до 10 с, где только что созданного чата ещё нет; `buildListViewRows`/
  `loadProjectSessions` держат строку текущей сессии (`source:"local"`, `_localAt` < 30 с),
  пока сервер догоняет. Без этого новая строка схлопывалась и раскрывалась второй раз.
- Проверено: тест 97 (jsdom: boot без анимаций, enter 380/height, rename 150+260 без
  пересоздания узлов, leave 300 с `.leaving` до конца анимации, повторный рендер без
  изменений — 0 анимаций); реальный Chrome (Mac) v165: новая строка 380 мс height
  0→38.8px один раз, автопереименование «Новый чат» → заголовок 150+260 мс на `.tl`,
  удаление через REST — `.srow.cur.leaving`, height 38.8→0 за 300 мс, узел удалён, ошибок
  JS нет. 608 ok.
## v: 166: удаление заметнее, черновая строка «Новый чат», курсор-указатель на кнопках

- Удаление строки: `startRowLeave` — 380 мс, `cubic-bezier(.4,0,.2,1)`, height/padding/
  margin/opacity схлопываются + `translateX(-14px)` (старая `cubic-bezier(.22,.85,.25,1)`
  с 300 мс почти мгновенно «схлопывала» строку в начале — казалось, что анимации нет).
  Замер в Chrome: высота 39→28→7→1 px на 0/106/206/306 мс, opacity 1→0.73→0.19→0.03.
- `deleteCurrent`: после успешного DELETE сразу `dropSessionRow(oldSid)` — убирает строку из
  `fullRows/lastRows/projRows`, стартует схлопывание в DOM и кладёт id в `recentlyDeleted`
  (12 с), чтобы кэш списка (`fetchSessions`/`/projects/sessions`) не вернул строку и не
  оборвал анимацию; фильтр в `buildListViewRows`/`renderProjectRows`.
- Черновая строка «Новый чат» (`DRAFT_ROW_ID = "__new__"`, `draftRow`): `newSession()` сразу
  показывает её в списке (сверху, `.cur`, с полоской проекта если чат в проекте) с
  анимацией появления 380 мс, при этом сессия на сервере по-прежнему НЕ создаётся до первой
  отправки (v138 действует). В `renderSessions`/`renderProjectRows` строка подмешивается
  при `!S.sessionId && newChatCtx`, в `drawListView` sig учитывает черновик. В `launchRun`
  `consumeDraftRow(sid)` подменяет `data-sid` у того же DOM-узла — никакой второй анимации.
  Уход из нового чата без отправки (`loadSession` → `clearDraftRow`) — строка
  схлопывается. Клик по черновой строке только закрывает шторку и фокусирует поле.
  Клик по обычной строке берёт id из `row.dataset.sid` в момент клика (не из замыкания).
- Курсор: `button:not(:disabled){cursor:pointer}` (+ `.srow.leaving{cursor:default}`);
  проверено computed cursor=pointer у #btn-new2/#btn-projects/#btn-rename/#btn-del/#send/#btn-menu/.srow.
- Тесты 17, 42 (черновая строка и превращение в реальную), 97 (380 мс, .leaving). Реальный
  Chrome v166: клик «Новый чат» — строка `__new__` 380 мс height 0→38.8; после отправки тот
  же DOM-узел с реальным sid, без второй анимации; автопереименование 150+260; удаление
  кнопкой в шапке (confirm) — `.srow.cur.leaving` 380 мс, узел удалён, ошибок JS нет. 613 ok.
## v: 167: удаление черновой/обычной строки не «обрывается» при перерисовке списка

- Симптом владельца: при клике «Новый чат» → переключение на другую сессию без отправки
  схлопывание черновой строки иногда (~60%) начиналось плавно и резко заканчивалось.
  Причина: `paintRowList` расставлял строки по `box.children[i]`, считая индекс вместе с
  уходящей `.leaving`-строкой; любая перерисовка во время 380 мс (точечный патч
  `sessions.changed` после PATCH unread/открытия чата, `utSoon`, список) выталкивала
  уходящую строку в конец списка — строки над ней резко прыгали, визуально анимация
  «обрывалась»; в ветке удаления она ещё и помечалась `.leaving` ПОСЛЕ расстановки, т.е.
  в этой же перерисовке считалась обычной.
- Фикс: в `paintRowList` сначала помечаются уходящие (`startRowLeave`), потом расстановка
  курсором `cursor = box.firstElementChild` с пропуском `cursor._leaving` (уходящие строки
  не считаются и не двигаются), затем enter-анимации новых строк. `startRowLeave` отменяет
  ещё идущую enter-анимацию (`el._enterAnim`) после замера текущей высоты — схлопывание
  стартует с измеренной высоты/отступов без скачка и без двух конфликтующих анимаций.
- Проверка: тест 97 дополнен (перерисовка `renderSessions(lastRows)` во время `.leaving`
  не двигает уходящую строку и не запускает лишних анимаций). Реальный Chrome v167: 6
  прогонов «Новый чат → клик по реальной сессии» — уходящая строка всё время первый
  ребёнок (top 66–68 px), высота плавно 39→…→0 за ~380–430 мс, maxDrop ≤5 px/кадр,
  принудительная перерисовка на 130 мс не меняет картину; ошибок JS нет. 615 ok.

## ver 169: официальный транспорт целиком (token-mode), api_server и ?api=1 удалены (24.12)

- Гейтвей: `HERMES_DASHBOARD_SESSION_TOKEN=file:~/.hermes/webapp_session_token` в юните
  (drop-in `hermes-gateway.service.d/session-token.conf`); `/api/status` показывает
  `auth_providers: [basic, session-token]`. REST на :9120 — `Authorization: Bearer <токен>`,
  WS — `/api/ws?token=<токен>` (без сабпротокола; с `hermes-gateway-v1` браузер отклонит
  ответ без Sec-WebSocket-Protocol).
- serve.py — свой origin: `/api/*` (GET/POST/PATCH/DELETE) проксирует в `127.0.0.1:9120`
  с токеном (ETag/304 пробрасывает), `/ws` — мост с одноразовым тикетом (как раньше).
  `/session.json` → `{same_origin: true}`. `/live`, `/live/claim`, `read_key`, api_server
  (:8642) из serve.py убраны; кеш `/sessions` берёт `/api/profiles/sessions?profile=default`.
- Список: `/api/sessions?limit=100&offset=0&min_messages=1&archived=exclude&order=recent&exclude_sources=…`
  (у :9120 лимит ≤100, иначе 422). Ответ `{sessions,total,…}` (а не `data`), есть `unread`/`last_read_at`.
- История: `/api/sessions/{id}/messages` → `{session_id, profile, messages, pagination}` (ключ `messages`).
  Деталь `/api/sessions/{id}` — плоский объект (без `session`).
- Записи: PATCH/DELETE требуют «забор» версии — `GET /api/sessions/{id}/mutation-snapshot`
  → `request_id` (uuid) + `expected_revision` (+ `expected_generation`); без него 409
  `client_upgrade_required`, при устаревшей ревизии 409 `revision_conflict` (клиент: sessionWrite,
  1 повтор). DELETE — те же поля в query string; удалённая/отсутствующая — идемпотентно 200/404.
- Клиент: `?api=1`, `WS_API`-развилка, откат WS→REST `/v1/runs`, `/live`-поллинг (`syncLive`)
  и `claimRun` удалены; `/v1/runs*` остался только как внутренний shim `wsApi` над RPC
  (prompt.submit, prompt.receipt, session.interrupt/steer, events.since). `WS_API` = наличие WebSocket.
- Тесты: фейковый сервер отдаёт официальные формы и fencing; 618 ok (сценарии с REST-прогоном
  s2/s6/s48/s85 переведены на фейковый гейтвей, s3/s7/s11 удалены как легаси).

## ver 170: непрочитанное — схема официального клиента (кросс-девайс)

- Источник правды — `unread` строки списка (`/api/sessions`): гейтвей считает
  `last_active > last_read_at` (NULL = прочитано, 0 = явно непрочитано).
  Поля `unread`, `last_read_at`, `_lineage_root_id`, `_lineage_ids` сохраняются в `wsRow`.
- serve.py: `/read-state` (и его 0.6с кеш) удалён — клиент больше не ходит в SQLite за
  unread; `/user-times` оставлен (сортировка по моему последнему сообщению — намеренно).
- Клиент (`client/index.html`): `setSessionUnread` — оптимистичный guard 10с +
  последовательные записи на строку + 1 повтор; `unreadGuardValue(key, sid, row)`
  снимает guard, когда пришла страница, начатая после записи (`fetched_at > savedAt`,
  как confirmUnreadWrites у официала); при ошибке PATCH — откат к серверному значению.
  Ключи — durable id линии (`_lineage_root_id`), поиск строки по id/root/`_lineage_ids`.
- Локально: метка `hl_unread_marks` (durable id → {at,sid}) на «финиш в фоне»
  (точка сразу, до обновления списка); снимается при открытии/прочтении, когда сервер
  уже отдаёт `unread:true`, или когда `last_read_at` новее метки (прочитано на другом
  устройстве). `noteFinishedUnread` через 0.9с смотрит detail: PATCH `unread:true` шлёт
  только при `last_read_at == NULL` (иначе гейтвей сам выведет unread и не перетрёт
  чужое прочтение).
- Открытый видимый чат: `ensureCurrentRead()` после загрузки списка/истории/возврата
  из фона/открытия/отправки → PATCH `unread:false`, если `row.unread===true` или есть
  метка (guard=false не блокирует метку). Пока чат на экране и приходят сообщения —
  серверная отметка обновляется, значит на других устройствах точка не загорается.
- `dotClass`: busy/run → жёлтая; текущий видимый чат → без точки; guard=true или метка
  или `row.unread===true` → `dot done`; иначе `dot`.
- Возврат из фона: видимый открытый чат сам прочитывается (PATCH false), скрытый —
  получает метку; старые RESUME_UNREAD_HOLD/KEEP и опрос `/read-state` 6с удалены.
- Тесты: фейк отдаёт `withU` (unread/last_read_at) в списке/детали/патче; s54/s71/s79
  переписаны под новую семантику; новый s99 — сжатие (lineage) сохраняет точку/PATCH.

## ver 171: история как у официала (120 / tool_preview_chars / before_cursor)

- Первая страница: `limit=120&order=latest&include_compacted=1&tool_preview_chars=2048`
  (HIST_OPEN=120, HISTORY_WINDOW_LIMIT официала; обрезка длинных tool-выводов 2КБ).
- Догрузка старых: `before_cursor=<pagination.next_cursor>&include_compacted=1&tool_preview_chars=2048`
  без `offset`/`order`; `has_more` и следующий курсор — из `pagination` (offset остаётся
  только фолбэком для старого бэкенда и для случая обрезки окна по HIST_RENDER=60:
  если строки обрезали по видимым пузырям, курсор на границе уже не совпадает —
  histCursor сбрасывается, догрузка идёт по offset, чтобы не пропустить дыру).
- histCursor хранится в histCache (возврат в чат продолжает с правильного места);
  prefetchHistCache тоже с preview и курсором.
- Раскрытие длинного tool-вывода по клику НЕ делаем (у нас чипы только у свежего
  сообщения, полные тела старых тулколов не нужны) — сознательное отличие от официала.
- Тест s100: параметры первого запроса, 120 строк, курсор, догрузка строго по before_cursor;
  s72 обновлён на limit=120. Полный прогон: 634 ok, 1 fail (s72) → после правки ожидания ok.

## ver 172: статусы строк как у официала, склейка запросов, api_server выключен в конфиге

- Статусы строки (`sessionStatus`): working (S.runs/busy) > needs-input (открытая
  карточка clarify/approval — статичная янтарная `.dot.ask`) > unread > draft > idle;
  `STATUS_RANK` как в session-dot-state.ts. Основная сортировка списка остаётся нашей
  (по времени моего последнего сообщения, п.4 задачи) — статус только тай-брейк при
  равных отметках (после last_active).
- `fetchMessagesJson`: одинаковые GET /messages в полёте склеиваются в один запрос
  (coalescing в духе LATEST_MESSAGES_HANDOFF_TTL официала, но без кеша завершённых
  ответов — свежесть после финиша не страдает). Используется в открытии чата,
  догрузке старых страниц, авто-доборе и prefetch кэша.
- `platforms.api_server.enabled: false` в ~/.hermes/config.yaml (применится при
  перезапуске гейтвея; бэкап config.yaml.pre-apisrv).
- Тест s101: статусы (idle/unread/needs-input/working, ранги) и склейка запросов.
  Полный прогон: 642 ok, 0 fail.

## ver 173: прямые вызовы WS — REST-фасад /v1/runs удалён

- Удалены wsIntercept/wsApi/jres; `api()` = обычный fetch (никаких перехватов путей).
- Прямые функции протокола: `wsCreateSession` (session.create), `wsStartRun`
  (image.attach_bytes/file.attach → prompt.submit с submission_id; повтор после обрыва
  идёт с тем же submission_id), `wsRunEvents` (SSE-поток из WST-кадра, sseFromRun),
  `wsRunReceipt`/`wsRunState` (prompt.receipt), `wsStopRun` (session.interrupt с
  execution_generation и повтором на stale_generation), `wsSteerRun` (session.steer),
  `wsRespondRequest` (ответ на серверный clarify/approval по JSON-RPC id).
- Обновлены все места: создание сессии, launchRun, streamEvents, steer, stopRun,
  runStatus, attachRun, reconcileStaleRuns, карточки clarify/approval.
- Тест s102: фасада нет, prompt.submit идёт с submission_id, /v1/runs не упоминается.
  Полный прогон: 646 ok, 0 fail.

## ver 174: approval-карточки в новом чате + ghost-подсказка prompt.suggestion

- **Багу с approval нашли вживую**: в новом чате (создан первой отправкой) `logOwner`
  остаётся null до первой загрузки истории, а `approvalCard` звал `flushCards()` только
  при `logOwner === sid`. Карточка `approval.request` (и `approval` серверный запрос)
  тихо лежала в `S.cards` до смены чата — выглядело как «approval не работает», хотя
  clarify в уже открытых чатах рисовалась. Фикс: `(!logOwner || logOwner === sid)`
  для текущего чата. Проверено вживую: approval.request на запись SOUL.md → карточка →
  «Запретить» → rpc `approval.respond {session_id, execution_generation, prompt_id,
  choice:"deny"}` → `approval.settled` → агент получил отказ. Серверный JSON-RPC
  `approval` (srq) отвечает кадром `{result:{choice}}` (покрыто тестом s104).
- **prompt.suggestion** (ghost-текст в пустом композере, правила @hermes/shared/prompt-suggestion):
  трек на сессию: `message.start(turn_id)` → `message.complete` → `prompt.suggestion`
  с тем же `turn_id` и текстом; показываем только при пустом черновике/без вложения,
  не в работе и без открытой карточки clarify/approval; Tab/→ (plain, не IME) или тап
  заполняют черновик (никогда не отправляют); Esc скрывает до следующего хода; чужой
  turn_id игнорируется; трек живёт в Map по sid (≤64), в другом чате своя подсказка.
  Живая проверка: реальный гейтвей прислал prompt.suggestion после 2-го хода
  («Ответь ровно одним словом: нет»), ghost появился, accept заполнил поле, не отправил.
  Тесты s103 (ghost/accept/Esc/чужой turn) и s104 (approval в новом чате + srq).
  Полный прогон: 670 ok, 0 fail.

## ver 175: индикатор запроса (needs-input) важнее «в работе»

- Гейтвей в `session.active_list` отдаёт status `"waiting"`, если ход ждёт ответа
  (approval / clarify / sudo / secret / vault) — клиент теперь хранит `S.waiting`
  отдельно от `S.busy` (сессия остаётся занятой, но для списка это needs-input).
- `needsInput(sid)` = карточка в `S.cards`, ИЛИ `S.waiting.has(sid)`, ИЛИ в ленте
  текущего чата есть `.card:not(.done)` (без требования logOwner — работает и в новом
  чате). Отвеченная approval-карточка получает класс `done` (clarify уже получал).
- Приоритет как у официала (session-dot-state: «блокирующий вопрос гасит дугу
  working»): `dotClass` → `dot ask` раньше `dot run`; `sessionStatus` → needs-input
  раньше working; `STATUS_RANK` тот же.
- На `clarify.request/approval.request/settled` сразу дёргаем `wsActiveSoon()`, чтобы
  статус waiting/working подтянулся без ожидания 30-секундного опроса.
- Тест s101 расширен: waiting от active_list важнее busy; открытая карточка важнее S.busy;
  после ответа/закрытия возвращается run. Полный прогон: 675 ok, 0 fail.

## ver 176: не оставлять тулколы «пустыми строками» (.chip.pend)

- Симптом: при скрытом приложении/шторке списка часть чипов тулколов оставалась
  невидимой (opacity:0 → строка-пустышка в пузыре). Механика: `.chip.pend` — чип,
  пришедший, когда чат не на экране (`textPartInView` false: вкладка скрыта, шторка
  открыта, другой чат, detached). Проявляли его только `revealPendingChips(ctx)` —
  и только пока `ctx` жив (`!ctx.done`), а после завершения хода/закрытия шторки
  пути проявления не было; при переиспользовании узла (`syncBubbleNode` ветка
  hasReveal) `.pend` переносился в историческую ленту навсегда.
- Фикс: `revealLogPendingChips(animate)` — снимает `.pend` со всех чипов текущей
  ленты (с fresh-волной, если видно) и вызывается: при возврате из фона (сразу и
  после loadSession), в конце loadSession, при закрытии шторки; в `syncBubbleNode`
  hasReveal-ветке `.pend` снимается при усыновлении; плюс фоновая страховка раз в
  секунду, если в видимой ленте остался `.pend`. Тест s105: чипы под шторкой,
  завершение хода под шторкой, возврат; застрявший .pend и возврат из фона.
  Полный прогон: 681 ok, 0 fail.

## v: 177: шторка списка тянется за пальцем (интерактивный свайп)

- Владелец: вид остаётся полноэкранным (шторка 100% ширины), меняется только жест —
  раньше порог 60 px + CSS-переход .24s, теперь шторка следует за пальцем.
- Открытие — от левого края (`EDGE=28`), закрытие — влево в любом месте открытой шторки.
  Направление по первым `LOCK=7` px: если |dy| ≥ |dx| или движение против нужного
  направления — отдаём прокрутке (`tracking=false`, `preventDefault` не зовём).
  При горизонтальном драге — `touchmove` с `{passive:false}` + `preventDefault()`.
- Во время драга inline `transform: translateX(x px)` (clamp −width..0) и
  `transition:none`. Флик — скорость по последнему короткому отрезку (≤120 мс до
  отпускания, пауза перед touchend = 0); иначе решение по половине пути.
  Докатывание: класс `.open`/`openDrawer()`/`closeDrawer()` применяются сразу,
  inline transition `transform Nms cubic-bezier(.2,.9,.3,1)` пропорционально
  оставшемуся пути (мин 120 мс), затем inline-стили снимаются по `transitionend`
  с таймером-страховкой. Целевое состояние — класс; inline не оставлять.
- Новый touchstart во время докатывания подхватывает позицию через вычисленный
  `transform` (matrix tx), отменяет таймер — без скачка.
- После реального драга гасится один случайный `click` (capture-слушатель на window,
  флаг живёт до клика или 120 мс), иначе свайп по строке открывал бы чат.
- Проверено: jsdom-тест s106 (15 проверок: следование, флик, возврат, закрытие,
  вертикаль, cancel, клик); реальный Chromium 156 headless, мобильная эмуляция
  390×844 (`Input.dispatchTouchEvent`): inline tx = −340/−150 на драге, после
  отпускания `open` и `computed none`, закрытие −60/−300 → matrix(−390). Скрин
  середины драга: панель выехала на 240 px, справа виден чат. Полный прогон:
  696 ok, 0 fail.

## v: 178: тень при открытии и плавнее флики

- Тень: `.open` давал `box-shadow`, а при протягивании из закрытого состояния
  шторка ещё не `.open` — тени не было; при закрытии `.open` оставался до отпускания,
  поэтому тень была. Добавлен класс `.dragging` (ставится при захвате драга,
  `#drawer.dragging{box-shadow:0 0 40px rgba(0,0,0,.35)}`), снимается в
  `cleanupSettle` после докатывания — тень есть оба направления и не пропадает
  на возврате.
- Флики: `FLICK` 0.35→0.55 px/мс, добавлен `FLICK_MIN=0.08` (мазок меньше 8%
  ширины не открывает/не закрывает как флик), докатывание `SNAP_MS=320`,
  `SNAP_MIN=260` (было мин 120 мс — резко), easing `cubic-bezier(.22,.61,.36,1)`.
  В `endDrag` `curX` берётся по финальной точке `touchend` (палец мог уйти дальше
  последнего `touchmove`).
- Проверено: jsdom s106 (18 проверок) + реальный Chromium 390×844: во время
  открывающего драга `boxShadow` = `rgba(0, 0, 0, 0.35) 0px 0px 40px 0px`,
  `dragging=true`; после отпускания transition `transform 260ms ...`, computed
  tx −77 → −8 → `none`; флик 90 px открылся за 260 мс. Полный прогон: 699 ok, 0 fail.

## v: 179: MEDIA внутри фразы, /media из /root/work, ровные отступы вокруг текста

- Симптом: ответ агента «… — в CSV: MEDIA:/root/work/ga_billing_map.csv» показал
  сырой путь, а не файл. Причины две: (1) `expandMediaDirectives` понимал только
  строку, целиком состоящую из `MEDIA:…`; (2) `/root/work` не входил в разрешённые
  корни `/media` (403 not allowed).
- Клиент: `expandMediaDirectives` теперь находит `MEDIA:/abs/path` и внутри фразы
  (после `MEDIA:` пробел допустим, хвостовая пунктуация `.,;:!?` не съедает путь),
  пропускает ``` и `инлайн-код`. Отдельная строка — как раньше абзацем; картинка/
  видео/аудио внутри фразы — отдельным блоком; файл-карточка (`a.sent-file` с
  `download`) — ссылкой в строке. `mediaDirectiveHtml(path, inline)`.
  Типы: img png/jpg/jpeg/gif/webp/avif/bmp; video mp4/webm/mov/m4v/ogv; audio
  mp3/m4a/wav/ogg/oga/flac/aac/opus; остальное (csv/pdf/txt/md/xlsx/docx/zip/…)
  — файл-карточка. Те же расширения добавлены в `INLINE_MEDIA_TYPES` serve.py.
- Сервер: drop-in `/etc/systemd/system/hermes-lite-web.service.d/media-dirs.conf`:
  `Environment=HERMES_MEDIA_ALLOW_DIRS=/root/work` (+ daemon-reload/restart).
  `/media` по-прежнему local-only, realpath внутри разрешённых корней, .env/.key/
  .db/... — 403, не-media отдаётся attachment. Разбор `HERMES_MEDIA_ALLOW_DIRS`
  теперь принимает и запятые (как в README), не только `:`.
  Проверено curl: `/root/work/ga_billing_map.csv` → 200 text/csv attachment;
  `/root/work/c-serenity.png` → 200 image/png inline; `/root/work/.../report.txt`
  → attachment; `/root/.hermes/credentials/cloudflare.md` и `/etc/passwd` → 403.
- Отступы: `.tools` был `margin:0 0 6px` — сверху от текста был отступ (margin-bottom
  чипов), снизу до следующих чипов 0. Теперь `.tools{margin:6px 0}`; у крайних
  `.tools` внешние margin обнуляют `.msg>*:first-child/last-child`, у абзаца текста
  margin'ы 0. Реальный Chrome: gap над текстом 6 px = gap под текстом 6 px.
- Проверено: jsdom s98 расширен (inline CSV/картинка, инлайн-код, хвостовая точка,
  таблица всех расширений), новый s107 (вычисленные margin'ы); полный прогон
  707 ok, 0 fail. Реальный Chrome 390×844 (demo.py): `md()` с тем же текстом даёт
  `<a class="sent-file" href="/media?path=%2Froot%2Fwork%2Fga_billing_map.csv"
  download="ga_billing_map.csv">📎 ga_billing_map.csv</a>`, сырого MEDIA нет.

## v: 180: отступ у файл-плашки `.sent-file` симметричный

- Было `margin:0 0 6px` — под плашкой 6 px, сверху 0 (в одиночном пузыре замер
  Chrome: сверху 11 px от края пузыря, снизу 17 px). Теперь `margin:6px 0`:
  одиночная плашка в пузыре — 17/17 px; после текста — 15.6/17 px (разница из-за
  `p` margin-bottom .6em у предыдущего абзаца).
- Проверено: jsdom-тест 107 дополнен (`marginTop`/`marginBottom` = 6px), полный
  прогон 708 ok, 0 fail; реальный Chrome (demo.py 390×844) — `spaceAbove 17 =
  spaceBelow 17`.

## v: 181: MEDIA-карточка — отдельным абзацем (равные отступы сверху/снизу)

- Симптом владельца: «плашка внутри текста, сверху отступ меньше, чем снизу».
  Причина: файл-карточка оставалась inline `<a class="sent-file">` в абзаце, и если
  она стоит в конце абзаца перед следующим текстом, снизу к её `margin:6px` добавлялся
  `margin-bottom:.6em` абзаца (9.6px) + leading — замер Chrome (390×844, текст того
  самого сообщения): сверху 10.8 px, снизу 18.59 px.
- Фикс: `mediaDirectiveHtml` всегда возвращает блок `<p>…</p>` для всех типов,
  `expandMediaDirectives` и inline-директиву выносит отдельным абзацем
  (`\n\n<p>…</p>\n\n`), текст до и после становится своими абзацами; хвостовая
  пунктуация после блока отбрасывается. Замер Chrome на том же тексте после фикса:
  сверху 20.39 px, снизу 18.59 px (разница 1.8 px — разница descender/ascender
  соседних строк, сверху уже не меньше).
- Проверено: jsdom s98 (добавлена проверка «До плашки … После плашки» → три <p>),
  s107; полный прогон 709 ok, 0 fail; реальный Chromium 390×844 (demo.py) — замеры выше.


## v: 182: неудачная отправка в «Новый чат» — тост всегда + diag `sendFail`

- Симптом (25.12): новую сессию создать не успели (гейтвей был занят долгим ходом
  в другом чате, отвечал по 20+ с — не хватало памяти), сессия появилась пустой
  (0 сообщений, скрыта фильтром `min_messages=1`, потом снята `ws_orphan_reap`),
  а сообщение пропало молча: тост и возврат текста в поле были внутри
  `if (me.current && S.sessionId === "")`, а человек уже успел открыть другой чат.
- Фикс: в ветке `if (!(s && s.id))` тост «Не удалось создать сессию: <причина>» и
  `diagSend({kind:"sendFail", step:"session.create", err, current})` — вне `me.current`;
  возврат текста/вложения в поле и `newChatCtx = draft` по-прежнему только в своём
  новом окне (в чужой чат текст не вставляем). В `launchRun` catch — тоже
  `sendFail` (`step: prompt.submit | retry | stream`) и тост с текстом ошибки
  (мёртвый фильтр `start failed` убран). `diagSend` с `force:true`, чтобы троттлинг 80 мс не съел запись.
- Проверено: jsdom-тест 108 (сбой session.create приходит после ухода в другой чат:
  тост + `sendFail{step:"session.create",current:false}` + текст не попал в чужое
  поле; и в своём окне текст возвращается), фейковый гейтвей получил
  `createFail/createFailDelay` и `_reply(id, result, error)`; полный прогон
  720 ok, 0 fail.


## v: 183–184: «видел → сразу, не видел → плавно» + чат не перерисовывается

- Симптом (25.12): после перехода на официальный транспорт анимации «слетели»: на
  возврате в чат с идущим ходом волной проигрывались чипы и заново pop-алось своё
  сообщение; при возврате в чат, где ход закончился, сперва рисовался устаревший кэш,
  а через 0.4–2.5 с soft-diff молча подменял пузырь (`plus:1 minus:1`); при открытии
  чата с невиденным финалом заново анимировались чипы, которые уже видели в живом ходе.
  Код анимаций при этом совпадал с v: 167 — ломали сценарии нового транспорта (120 строк
  истории, частые silent-перечитки на reconnect/`sessions.changed`, `revealLogPendingChips`).
- Правило владельца (записано в скилл `hermes-lite-web-client` и `docs/animation-rules.md`):
  «видел → сразу, не видел → плавно». Тулкол/текст, пришедший пока приложение было в
  фоне / открыт другой чат и ещё не виденный — появляется плавно (чипы fresh-волной,
  текст кусками `.rw`); уже виденное — сразу, без повтора. Открытая сессия после первой
  загрузки не перерисовывается: только невидимое обновление пузырей на месте и
  дописывание; скролл не прыгает, элементы на местах.
- Фикс:
  1. `refreshHistCache(sid, delay)` — после своего хода (`launchRun finally`, 2600 мс
     если был `.rw`, иначе 1200) и повторно для чужого фонового (`wsForeignFinish`, 1500)
     обновляет `histCache`/снимок, а для открытого чата ещё `histMsgs`+`histSig` из базы,
     НЕ трогая DOM: возврат сразу рисует свежий кэш, подмены пузыря нет.
  2. Учёт увиденного: `hl_tool_seen` (sid → id тулколов, `data-tid` на чипе) и
     `hl_text_seen` (sid → хэши показанных текстов ассистента). `markToolSeen/markTextSeen`
     при фактическом показе на экране (live-создание в view, раскрытие на возврате, конец
     `loadSessionNow` при видимой вкладке без шторки); `toolWasSeen/textWasSeen` перед
     анимацией. `revealPendingChips`, `revealLogPendingChips`, `revealHistoryChips`,
     `revealLastHistoryFinal` анимируют только невиденное, виденное ставят сразу.
  3. `popHistoryBubbles` не запускается, если у чата живой ход (пузыри уже видели);
     усыновлённый live-пузырь без fade, если высота не изменилась.
  4. `syncBubbleNode` обновляет пузырь на месте: чипы по `data-tid` (`_patchChipInPlace`),
     текстовые части — только изменившиеся; `innerHTML` всего пузыря больше не
     пересоздаётся, если структура та же.
  5. Soft-diff сохраняет позицию чтения и когда меняется только хвост, если читатель не
     у нижнего края (`preserveView = !tailOnly || !wasAtBottom`).
- Проверено: тест s109 (всё видел → без fresh/.rw; видел один чип → он сразу, два волной
  0/70 мс, текст после них), s89/s94–s96/s105; полный прогон 726 ok, 0 fail; Chrome:
  возврат в середине хода — волна только по невиденным чипам (replays seen = 0), нет
  `sendPop`; возврат после финала — один cache-рендер, повторных рендеров и моргания нет.


## v: 185: в ленте больше не показывается сводка компактизации (display_kind=hidden)

- Симптом (25.12): после перезапуска приложения при входе в чат последним сообщением
  ассистента показывалась сводка компактизации контекста (`[CONTEXT COMPACTION —
  REFERENCE ONLY] …`, куча служебных строк). После перехода в другую сессию и обратно
  пропадала: в первом рендере строки шли в порядке выдачи REST (hidden-строка приезжает
  в конце, после обычных сообщений, с ролью assistant), а при повторном входе
  `mergeMsgs` пересортировывал по timestamp и строка уходила вверх в историю.
- Причина: gateway пишет model-facing строки с `display_kind="hidden"` (сводка
  компактизации, служебные решения композера; `gateway/session_display.HIDDEN`,
  compaction_display), официальный клиент их не рисует; у нас `machineryRow` скрывал
  только internal_notification/process_complete/async_delegation_complete.
- Фикс: `"hidden"` добавлен в `MACHINERY_KINDS` → отфильтровано в `visibleRow`,
  `turnAfterIdOf`, `assistantFinalKey/Ts`, `snapCompact` (снимок тоже), событиях
  `message.start` (`wsForeignAdopt`, `wsPendingAdmission`).
- Проверено: тест 110 (hidden-сводка и hidden-строка пользователя не рисуются, обычный
  ответ на месте, один пузырь ассистента); полный прогон 730 ok, 0 fail.


## v: 186: поздний pinBottom после REST больше не швыряет читающего вниз

- Симптом (25.12, лог v: 184): при открытии чата из кэша (render `why:"cache"`) через
  4–6 с падал `jumpBottom pinBottom <- loadSessionNow` — уже ПОСЛЕ того, как человек
  начал читать/листать: в `f2673a6c` scrollTop 1700 → низ (h 3539), скачок на ~1.1k px;
  у соседнего `87423c83` в логе 16:05:14 ещё и `render soft plus:8 minus:7` (все пузыри
  пересобраны из-за hidden-строки компактизации — вылечено в v: 185).
- Причина: `pinBottom()` стоял в самом конце `loadSessionNow`, т.е. после `await`
  REST истории; кэш рисовался и прокручивался вниз сразу, а медленный ответ REST
  (занятый гейтвей) повторно дёргал ленту вниз, игнорируя позицию чтения.
- Фикс: `pinBottom()` для hardOpen перенесён в синхронный блок открытия (сразу после
  отрисовки кэша/живого пузыря/«печатает», до первого кадра); в конце
  `loadSessionNow` осталось только `if (S.stick && !preservedView) follow()` —
  догоняем низ только если читатель и так у нижнего края.
- Проверено: тест 111 (кэш уже на экране и прокручен вниз до REST; читатель ушёл вверх
  (scrollTop 300, S.stick=false); через 400 мс пришёл REST — позиция не сдвинулась,
  jumpBottom не вызывался); полный прогон 734 ok, 0 fail.
