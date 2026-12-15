# hermes-lite — лёгкий HTML-клиент для Hermes Agent

Не альтернатива API, а тонкая морда поверх `platforms.api_server` (порт 8642),
который живёт **внутри** процесса гейтвея — второго агентского процесса нет.

## Файлы

- `client/index.html` — весь клиент: один файл, тёмная тема, стриминг через SSE,
  карточки инструментов, подтверждения команд, меню сессий (список/переход/удаление).
- `client/manifest.json`, `client/icon-*.png` — для «на экран Домой» на iOS / «в Dock» на macOS.
- `mock2.py` — заглушка api_server на stdlib с тем же форматом событий. Нужна, чтобы
  править UI без живого агента и без трат на модель:
  `MOCK_DELAY=1 MOCK_SEED=180 python3 mock2.py 8643`, затем открыть
  `index.html?srv=http://127.0.0.1:8643&key=mock-key-0123456789abcdef`.
  `MOCK_SEED` насыпает N сообщений в новую сессию — так проверяется окно истории
  и кнопка «Показать раньше».
- `livetest.sh` — прогон против живого API: `bash livetest.sh "промпт" имя_сессии`.
- `make_icon.py` — перерисовать иконку (Pillow).

## Обслуживание

```bash
systemctl status hermes-lite-web     # статика на :8080
systemctl restart hermes-lite-web    # нужен только после правки serve.py
```

Статика — отдельный systemd-сервис, потому что фоновые процессы, запущенные из
гейтвея, умирают при `/restart`. `index.html` читается с диска на каждый запрос,
поэтому после правки клиента перезапуск не нужен (на телефоне — перезагрузить страницу).

## Контракт (проверено на живом гейтвее)

- `POST /v1/runs {input, session_id}` + заголовок `Idempotency-Key` → 202
  `{run_id, status, replayed}`. Ключ обязателен: если ответ потерялся (iOS выгрузил
  страницу), повтор с тем же ключом вернёт тот же `run_id`, а не запустит второй прогон.
- `GET /v1/runs/{id}/events` → SSE, кадры `id: N` + `data: {"event","run_id","timestamp","seq",...}`.
  Клиент присылает `Last-Event-ID`: без него сервер отдаёт backlog с самого начала,
  и каждое переподключение (сторож 18 с, блокировка iPhone) дублировало карточки
  инструментов и заново собирало текст.
- События **этой** ручки: `run.started`, `message.delta{delta}`, `message.interim`,
  `tool.started{tool,preview}`, `tool.completed{tool,duration,error,preview}`,
  `approval.request{command,choices,prompt_id?}`, `clarify.request{question,choices,multi_select,prompt_id}`,
  `run.completed|failed|cancelled|interrupted`. Финальный текст едет в `run.completed.output`.
  `assistant.completed` здесь **не приходит** — он есть только у
  `/api/sessions/{id}/chat/stream`, поэтому клиент берёт текст из `output`.
- `GET /api/sessions/{id}/messages?limit=&offset=&order=latest` — постранично с конца
  (`order=latest` + `offset` = страница назад). Клиент держит окно 60 сообщений
  и догружает предыдущие кнопкой «Показать раньше», сохраняя позицию чтения.
- `GET/POST /api/sessions`, `GET /api/sessions/{id}`, `DELETE /api/sessions/{id}`
  (`POST` с пустым телом: имя сессии генерирует сам Hermes по первому сообщению).
- `POST /v1/runs/{id}/approval {request_id, execution_generation, choice}`
  (`once|session|always|deny`), `POST /v1/runs/{id}/clarify {request_id, execution_generation, answer}`,
  `POST /v1/runs/{id}/stop`.
- `GET /health` **без авторизации**, поэтому «сервер жив» != «ключ верный»: клиент
  проверяет ключ авторизованным `GET /api/sessions?limit=1` и иначе показывает
  экран подключения с сообщением про ключ.

## Что клиент делает сам, кроме API

- `serve.py`: статика, `GET /session.json` (ключ только для локальной сети),
  `POST /live/claim` + `GET /live` — общий реестр живых прогонов плюс занятые сессии
  из `state.db` (`session_turn_leases`), чтобы второе устройство видело чужой прогон
  и ходы из Telegram.
- Сеть к api_server в `/live` выполняется **вне** блокировки: под локом только чтение
  файла реестра, иначе один зависший запрос тормозил всех клиентов и блокировал claim.
- Разметка ответов чистится allowlist'ом тегов и атрибутов (`safeHTML`): ответ модели
  может содержать любой HTML, а блоклист пропускал `form`/`input`/`base` — этого
  хватает, чтобы нарисовать в чате фальшивую форму входа.
- Во время стрима текст показывается как обычный текст, markdown рисуется один раз
  на завершении: разбор 40 КБ стоит ~270 мс (замер), а дельта-кадры идут каждые 55 мс.

## Особенности здешнего окружения

- `venv/bin/python` при запуске скрипта из чужого каталога подхватывает рантайм-обёртку
  и теряет site-packages. Поэтому отладка — через stdlib-заглушку и curl, а не через
  импорт `gateway.*` в отдельном скрипте.
- Встроенный браузер (lightpanda) после `/restart` гейтвея может залипнуть на about:blank.
