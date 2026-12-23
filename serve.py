#!/usr/bin/env python3
"""Статика клиента + авто-вход + общий реестр живых прогонов.

Почему так: api_server без API_SERVER_KEY просто не стартует (ядро), поэтому
ключ остаётся на сервере. Но вводить его руками на телефоне незачем — клиент
забирает его у себя же (тот же origin). Снаружи (Funnel, чужой адрес) файл
отдаётся только с 403, поэтому публичный адрес ключ не выдаёт.

/live — зачем: у API есть «статус прогона по id», но нет «какие прогоны идут».
run_id живёт в localStorage того устройства, где нажали отправить, поэтому
второе устройство не знает, за чем следить. Здесь маленький общий реестр:
клиент кладёт run_id после старта (POST /live/claim), любое устройство читает
список (GET /live) и подключается к тому же потоку событий. Плюс занятые
сессии из state.db (session_turn_leases) — так видно и ходы из Telegram/TUI,
у которых run_id не бывает.
"""
import http.server
import base64
import contextlib
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import stat
import socketserver
import sqlite3
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HERMES_HOME_DIR = os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")
CLIENT = os.environ.get("CLIENT_DIR", os.path.join(BASE_DIR, "client"))
ENV = os.path.join(HERMES_HOME_DIR, ".env")
PORT = int(os.environ.get("PORT", "8080"))
API_PORT = 8642
API = f"http://127.0.0.1:{API_PORT}"
STATE_DB = os.environ.get("HERMES_STATE_DB", os.path.join(HERMES_HOME_DIR, "state.db"))
PROJECTS_DB = os.environ.get("HERMES_PROJECTS_DB", os.path.join(HERMES_HOME_DIR, "projects.db"))
# те же служебные источники, что клиент не показывает в списке (кроны, субагенты, вебхуки)
HIDDEN_SOURCES = frozenset({"cron", "subagent", "webhook", "msgraph_webhook", "kanban", "relay", "scheduler"})
LIVE_FILE = os.environ.get("LIVE_FILE", os.path.join(BASE_DIR, "live_runs.json"))
DEBUG_LOG = os.environ.get("DEBUG_LOG", os.path.join(BASE_DIR, "live_debug.log"))
UI_DIAG = os.environ.get("UI_DIAG", os.path.join(BASE_DIR, "ui-diag.log"))

# прогон, о котором забыли все устройства, не должен жить в реестре вечно
LIVE_TTL_S = 2 * 3600
# свежую запись не выбрасываем по 404: между POST /v1/runs и регистрацией статуса есть окно
LIVE_GRACE_S = 90
LIVE_CACHE_S = 1.0
TERMINAL = {"completed", "failed", "cancelled", "interrupted"}
# Список сессий: GET /api/sessions стоит 0,7-1,2 с (считает сообщения по каждой
# строке), поэтому клиент ждать не должен. Тяжёлый запрос делает фон, клиент
# получает готовый JSON. Обновляем, когда данные старше SESSIONS_FRESH_S.
SESSIONS_FRESH_S = 2.5
SESSIONS_WAIT_S = 3.0
# время последнего сообщения ПОЛЬЗОВАТЕЛЯ по каждой сессии: по нему клиент сортирует
# список (иначе он прыгает, пока агент работает в нескольких сессиях)
USER_TS_TTL_S = 30.0
# поиск по чатам (спотлайт в клиенте): FTS5-индексы messages_fts/messages_fts_trigram
# ядро уже ведёт само; здесь только читаем state.db. Минимум 3 символа — короткие
# запросы («по», «а») совпадают с тысячами сообщений и грузят диск впустую.
SEARCH_MIN_CHARS = 3
# без ORDER BY rank: на коротких/частых запросах rank-сортировка идёт до 0.8 с,
# а обычный скан hits с отсечкой в Python — ~0.03-0.1 с (замер на 91k сообщений)
SEARCH_HIT_SCAN = 240
# MEDIA:-вложения. Раздаём браузеру только кеш Hermes (и то, что оператор явно
# разрешил в HERMES_MEDIA_ALLOW_DIRS), а не весь диск: путь приходит из текста
# ответа модели и мог бы оказаться /etc/shadow или ~/.hermes/.env. Реальные
# пути (после realpath) обязаны лежать внутри разрешённого корня — так
# симлинк из кеша на секрет тоже не пролезет.
MEDIA_ALLOW_ROOTS = tuple(os.path.join(HERMES_HOME_DIR, d) for d in (
    "cache", "image_cache", "audio_cache", "video_cache", "document_cache", "browser_screenshots"))
INLINE_MEDIA_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp",
    ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac",
}
_BAD_MEDIA_NAME = re.compile(r"^(\.env(\..*)?|\.envrc|.*\.(pem|key|db|sqlite|sqlite3))$", re.I)


def media_payload(raw_path: str):
    """(abs path, 200, "") для /media или (None, код, причина)."""
    if not raw_path or "\x00" in raw_path:
        return None, 400, "bad path"
    real = os.path.realpath(os.path.expanduser(raw_path))
    roots = list(MEDIA_ALLOW_ROOTS)
    extra = os.environ.get("HERMES_MEDIA_ALLOW_DIRS", "")
    roots += [os.path.realpath(os.path.expanduser(x.strip()))
              for x in extra.split(os.pathsep) if x.strip()]
    if not any(real == r or real.startswith(r.rstrip("/") + "/") for r in roots):
        return None, 403, "not allowed"
    if _BAD_MEDIA_NAME.match(os.path.basename(real)):
        return None, 403, "not allowed"
    if not os.path.isfile(real):
        return None, 404, "not found"
    return real, 200, ""

_RUN_ID_RE = re.compile(r"^run_[0-9a-fA-F]{8,64}$")
_SESSION_RE = re.compile(r"^[A-Za-z0-9_.:@-]{1,200}$")
_PLATFORM_RE = re.compile(r"platform=([a-z_]+)")

_live_lock = threading.Lock()      # только файл реестра: сеть под ним не держим
_cache_lock = threading.Lock()     # кеш ответа /live на 1 с
_live_cache = {"at": 0.0, "body": None}
# .env читается на каждый запрос /live и /session.json — кешируем по mtime
_key_cache = {"key": "", "mtime": -1.0}
# опрос идёт каждые 3 с с каждого устройства: в журнал пишем не чаще раза в 15 с
_live_log_at = {"t": 0.0}
_sess_lock = threading.Lock()   # кеш списка сессий
_sess = {"at": 0.0, "body": None, "busy": False, "err": 0.0}
_user_ts = {"at": 0.0, "map": {}}   # session_id -> время моего последнего сообщения


def dbg(msg: str) -> None:
    """Короткий журнал обращений: видно, доходит ли /live и claim с реальных устройств."""
    try:
        with open(DEBUG_LOG, "a", encoding="utf-8") as fh:
            fh.write(time.strftime("%m-%d %H:%M:%S ") + msg + "\n")
        if os.path.getsize(DEBUG_LOG) > 300_000:
            os.replace(DEBUG_LOG, DEBUG_LOG + ".1")
    except OSError:
        pass


def read_key() -> str:
    try:
        mtime = os.path.getmtime(ENV)
    except OSError:
        return ""
    if _key_cache["mtime"] == mtime:
        return _key_cache["key"]
    key = ""
    try:
        with open(ENV, encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("API_SERVER_KEY="):
                    key = line.split("=", 1)[1].strip().strip('"').strip("'")
                    break
    except OSError:
        return ""
    _key_cache.update(key=key, mtime=mtime)
    return key


def is_local(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip.is_loopback or ip.is_private


def _load_live() -> dict:
    try:
        with open(LIVE_FILE, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {str(k): v for k, v in data.items() if isinstance(v, dict)}


def _save_live(state: dict) -> None:
    tmp = LIVE_FILE + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh)
        os.replace(tmp, LIVE_FILE)
    except OSError:
        pass


def run_status(run_id: str, key: str):
    """(status, session_id) прогона или (None, None), если API не ответил/не знает."""
    req = urllib.request.Request(
        f"{API}/v1/runs/{run_id}", headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            data = json.loads(resp.read() or b"{}")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
        return None, None
    if not isinstance(data, dict):
        return None, None
    run = data.get("run") if isinstance(data.get("run"), dict) else {}
    status = str(data.get("status") or run.get("status") or "") or None
    sid = str(data.get("session_id") or run.get("session_id") or "") or None
    return status, sid


def busy_sessions() -> list:
    """Кто сейчас пишет в сессию (аренда хода): платформа, id, до какого времени."""
    now = time.time()
    try:
        conn = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=1.5)
    except sqlite3.Error:
        return []
    try:
        rows = conn.execute(
            "SELECT conversation_id, holder, expires_at FROM session_turn_leases "
            "WHERE expires_at > ?", (now,)).fetchall()
    except sqlite3.Error:
        return []
    finally:
        conn.close()
    out = []
    for sid, holder, until in rows:
        match = _PLATFORM_RE.search(holder or "")
        out.append({"session_id": str(sid or ""),
                    "platform": match.group(1) if match else "",
                    "until": float(until or 0)})
    return [row for row in out if row["session_id"]]


def live_payload(key: str) -> dict:
    """Живые прогоны и занятые сессии.

    Опрос статуса идёт по HTTP к api_server и раньше выполнялся под общим локом: один
    зависший запрос тормозил всех клиентов и блокировал claim. Теперь под локом только
    чтение файла, сеть — снаружи, а чистка реестра пишет точечно (чужие записи не теряем).
    """
    now = time.time()
    with _live_lock:
        state = _load_live()
    runs: list = []
    stale: list = []
    for run_id, info in list(state.items()):
        started = float(info.get("t") or 0)
        if now - started > LIVE_TTL_S:
            stale.append(run_id)
            continue
        status, sid = run_status(run_id, key)
        if status in TERMINAL or (status is None and now - started > LIVE_GRACE_S):
            stale.append(run_id)
            continue
        runs.append({"run_id": run_id,
                     "session_id": sid or str(info.get("sid") or ""),
                     "status": status,
                     "age": round(now - started, 1)})
    if stale:
        with _live_lock:
            disk = _load_live()
            changed = False
            for run_id in stale:
                if run_id in disk:
                    disk.pop(run_id, None)
                    changed = True
            if changed:
                _save_live(disk)
    return {"runs": runs, "busy": busy_sessions()}


def _fetch_sessions(key: str, limit: int = 120):
    """Список сессий из api_server или None, если он не ответил."""
    req = urllib.request.Request(f"{API}/api/sessions?limit={limit}",
                                 headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read() or b"{}")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _user_times(ids) -> dict:
    """Время последнего сообщения пользователя по сессиям.

    Один GROUP BY по всей базе идёт 22 с (83 тыс. сообщений, роль в индексе нет),
    а по запросу на сессию — 0,3 с на 120 штук. Раз в USER_TS_TTL_S этого хватает.
    """
    out = {}
    try:
        conn = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=1.5)
    except sqlite3.Error:
        return out
    try:
        for sid in ids:
            try:
                row = conn.execute(
                    "SELECT timestamp FROM messages WHERE session_id=? AND role='user' "
                    "ORDER BY timestamp DESC LIMIT 1", (sid,)).fetchone()
            except sqlite3.Error:
                continue
            if row and row[0] is not None:
                out[str(sid)] = float(row[0])
    finally:
        conn.close()
    return out


_read_cache = {"at": 0.0, "body": None}
_read_lock = threading.Lock()
READ_CACHE_S = 0.6


def read_state_payload():
    """Unread по last_read_at (та же логика, что session_unread в ядре):
    unread = last_read_at не NULL и (last_read_at == 0 или последняя активность > last_read_at).
    last_active берём как MAX(timestamp) сообщений, иначе last_activity_at/started_at."""
    now = time.time()
    with _read_lock:
        if _read_cache["body"] is not None and now - _read_cache["at"] < READ_CACHE_S:
            return _read_cache["body"]
    body = {"unread": {}, "last_read_at": {}}
    try:
        conn = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=1.5)
    except sqlite3.Error:
        return body
    try:
        rows = conn.execute(
            "SELECT s.id, s.last_read_at, "
            "COALESCE((SELECT MAX(timestamp) FROM messages WHERE session_id=s.id), "
            "         s.last_activity_at, s.started_at, 0) AS la "
            "FROM sessions s WHERE s.last_read_at IS NOT NULL").fetchall()
        for sid, lr, la in rows:
            sid = str(sid)
            if lr is None:
                continue
            try:
                lrf = float(lr)
                laf = float(la or 0)
            except (TypeError, ValueError):
                continue
            body["last_read_at"][sid] = lrf
            if lrf == 0.0 or laf > lrf:
                body["unread"][sid] = True
    except sqlite3.Error:
        pass
    finally:
        conn.close()
    with _read_lock:
        _read_cache["at"] = time.time()
        _read_cache["body"] = body
    return body


def _sessions_refresh_async() -> None:
    """Один фоновый запрос за раз: клиент не должен ждать медленную ручку."""
    if not read_key():
        return
    with _sess_lock:
        if _sess["busy"]:
            return
        _sess["busy"] = True

    def work():
        body = _fetch_sessions(read_key())
        if body is not None and isinstance(body.get("data"), list):
            # время «моего последнего сообщения» — в том же фоновом потоке, не в запросе
            now = time.time()
            if now - _user_ts["at"] > USER_TS_TTL_S:
                ids = [str(r.get("id")) for r in body["data"] if isinstance(r, dict) and r.get("id")]
                _user_ts["map"] = _user_times(ids)
                _user_ts["at"] = now
            for row in body["data"]:
                if isinstance(row, dict):
                    ts = _user_ts["map"].get(str(row.get("id")))
                    if ts:
                        row["last_user_at"] = ts
        with _sess_lock:
            _sess["busy"] = False
            if body is not None:
                _sess["at"] = time.time()
                _sess["body"] = body
                _sess["err"] = 0.0
            else:
                _sess["err"] = time.time()

    threading.Thread(target=work, daemon=True).start()


def sessions_payload():
    """(body, age, error_at). Первый запрос после старта ждём, дальше отдаём кеш."""
    with _sess_lock:
        body = _sess["body"]
        age = time.time() - _sess["at"] if body is not None else None
        err = _sess["err"]
    if body is None or (age is not None and age > SESSIONS_FRESH_S):
        _sessions_refresh_async()
    if body is None:
        deadline = time.time() + SESSIONS_WAIT_S
        while time.time() < deadline:
            time.sleep(0.05)
            with _sess_lock:
                body = _sess["body"]
                age = time.time() - _sess["at"] if body is not None else None
                err = _sess["err"]
            if body is not None:
                break
    return body, age, err


# ── Проекты (кнопка «Проекты» и метки в списке) ────────────────────────────────
# В WS-ответе session.list (и в REST /api/sessions) нет project_id — членство
# считаем здесь из state.db, как это делает десктоп:
#   project_id = 'p_…' -> явно в проекте; '' -> отцеплена; NULL -> по папке (cwd).
def _norm_path(p) -> str:
    try:
        v = os.path.abspath(os.path.expanduser(str(p or "").strip()))
    except (OSError, ValueError):
        return ""
    return v.rstrip("/") or "/"


def _path_under(cwd: str, folder: str) -> bool:
    c, f = _norm_path(cwd), _norm_path(folder)
    if not c or not f:
        return False
    if c == f:
        return True
    return f == "/" or c.startswith(f + "/")


def _load_projects() -> list:
    """Активные проекты из projects.db (папки — из project_folders + primary_path)."""
    if not os.path.exists(PROJECTS_DB):
        return []
    try:
        conn = sqlite3.connect(f"file:{PROJECTS_DB}?mode=ro", uri=True, timeout=1.5)
    except sqlite3.Error:
        return []
    try:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT id, slug, name, color, icon, primary_path, archived FROM projects "
            "ORDER BY created_at ASC").fetchall()
        folders = {}
        try:
            for fr in conn.execute(
                    "SELECT project_id, path FROM project_folders ORDER BY is_primary DESC, added_at ASC"):
                pid = fr["project_id"]
                p = _norm_path(fr["path"])
                if p and p not in folders.setdefault(pid, []):
                    folders[pid].append(p)
        except sqlite3.Error:
            pass
    except sqlite3.Error:
        return []
    finally:
        conn.close()
    out = []
    for r in rows:
        if r["archived"]:
            continue
        pid = r["id"]
        fl = folders.get(pid) or []
        if not fl and r["primary_path"]:
            fl = [x for x in (_norm_path(r["primary_path"]),) if x]
        out.append({"id": pid, "slug": r["slug"] or pid, "name": r["name"] or r["slug"] or pid,
                    "color": r["color"], "icon": r["icon"], "primary_path": r["primary_path"],
                    "folders": fl, "count": 0})
    return out


def _session_project_rows():
    """Лёгкая проекция sessions из state.db (для членства, счётчиков и списка проекта)."""
    try:
        conn = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=1.5)
    except sqlite3.Error:
        return []
    try:
        conn.row_factory = sqlite3.Row
        return conn.execute(
            "SELECT id, source, title, model, started_at, message_count, cwd, project_id, "
            "archived, hidden, COALESCE(last_activity_at, started_at) AS last_active "
            "FROM sessions").fetchall()
    except sqlite3.Error:
        return []
    finally:
        conn.close()


def _resolve_session_project(row, projects, by_id) -> str:
    pid = row["project_id"]
    if pid == "":
        return ""            # явно отцеплена — по папке не притягиваем
    if pid and pid in by_id:
        return pid
    cwd = row["cwd"]
    if not cwd:
        return ""
    best, best_len = "", 0
    for p in projects:
        for f in p["folders"]:
            if _path_under(cwd, f) and len(f) > best_len:
                best, best_len = p["id"], len(f)
    return best


def _projects_scan(rows=None):
    """(проекты, membership {sid: pid}, by_id) — один проход по state.db."""
    projects = _load_projects()
    by_id = {p["id"]: p for p in projects}
    membership, counts = {}, {}
    for r in (rows if rows is not None else _session_project_rows()):
        pid = _resolve_session_project(r, projects, by_id)
        if not pid:
            continue
        membership[str(r["id"])] = pid
        src = str(r["source"] or "").lower()
        if ((r["message_count"] or 0) > 0 and not r["archived"] and not r["hidden"]
                and src not in HIDDEN_SOURCES):
            counts[pid] = counts.get(pid, 0) + 1
    for p in projects:
        p["count"] = counts.get(p["id"], 0)
    return projects, membership, by_id


def projects_payload() -> dict:
    projects, membership, _ = _projects_scan()
    return {"projects": projects, "membership": membership}


def project_sessions_payload(pid: str):
    """Строки проекта в форме session.list (id/title/source/started_at/last_active/…); None — нет такого."""
    rows = _session_project_rows()
    projects, _, by_id = _projects_scan(rows)
    proj = by_id.get(pid)
    if proj is None:
        return None
    out = []
    ut = user_times_payload([str(r["id"]) for r in rows]).get("times") or {}
    for r in rows:
        if _resolve_session_project(r, projects, by_id) != pid:
            continue
        if r["archived"] or r["hidden"]:
            continue
        if str(r["source"] or "").lower() in HIDDEN_SOURCES:
            continue
        out.append({"id": str(r["id"]), "title": r["title"] or "", "source": r["source"] or "",
                    "started_at": r["started_at"] or 0, "last_user_at": ut.get(str(r["id"]), 0),
                    "last_active": float(r["last_active"] or 0),
                    "message_count": r["message_count"] or 0,
                    "model": r["model"] or None, "running": False, "cwd": r["cwd"]})
    out.sort(key=lambda x: (x["last_active"] or x["started_at"] or 0, x["id"]), reverse=True)
    return {"project": proj, "sessions": out}


# ── Время последнего USER-сообщения по сессиям (/user-times) ──────────────────
# Сортировать список по last_active нельзя: оно меняется на каждом сообщении
# ассистента/инструмента, и строки прыгают, пока агент работает; сообщение с
# другого устройства (Telegram/телефон) до первого ответа вообще не видно.
# Считаем по state.db время последнего ОБЫЧНОГО user-сообщения (steer и
# служебные — мимо). Дёшево: один раз бэкфилл точечными запросами по индексу
# (session_id, id), дальше — один запрос «что нового после watermark» на вызов.
_UT_LOCK = threading.Lock()
_UT = {"known": {}, "wm": None, "all": None, "at": 0.0}
UT_TTL_S = 0.5
UT_TOP_SESSIONS = 300
_UT_PLAIN_USER = ("role='user' AND (display_kind IS NULL OR display_kind NOT IN "
                  "('steer','internal_notification'))")


def _ut_backfill(conn, sid: str) -> float:
    try:
        row = conn.execute(
            "SELECT timestamp FROM messages WHERE session_id=? AND " + _UT_PLAIN_USER +
            " ORDER BY id DESC LIMIT 1", (str(sid),)).fetchone()
        return float(row[0]) if row and row[0] else 0.0
    except sqlite3.Error:
        return 0.0


def user_times_payload(extra_ids=None) -> dict:
    """{'times': {sid: ts}, 'at': ...}. Кэш + инкрементальный догон по id>wm."""
    now = time.time()
    with _UT_LOCK:
        need_extra = False
        for x in (extra_ids or []):
            if x and str(x) not in _UT["known"]:
                need_extra = True
                break
        if _UT["all"] is not None and not need_extra and now - _UT["at"] < UT_TTL_S:
            res = _UT["all"]
            if extra_ids:
                res = dict(res)
                for x in extra_ids:
                    sid = str(x)
                    ts = _UT["known"].get(sid) or 0.0
                    if ts:
                        res[sid] = ts
            return {"times": res, "at": _UT["at"]}
        if not os.path.exists(STATE_DB):
            return {"times": {}, "at": now}
        try:
            conn = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=1.5)
        except sqlite3.Error:
            return {"times": {}, "at": now}
        try:
            ids = [str(r[0]) for r in conn.execute(
                "SELECT id FROM sessions ORDER BY COALESCE(last_activity_at, started_at) DESC LIMIT ?",
                (UT_TOP_SESSIONS,)) if r[0]]
            extra = [str(x) for x in (extra_ids or []) if x]
            known = _UT["known"]
            wm = _UT["wm"]
            if wm is None:
                for sid in ids + extra:
                    if sid not in known:
                        known[sid] = _ut_backfill(conn, sid)
                row = conn.execute("SELECT MAX(id) FROM messages").fetchone()
                wm = int(row[0] or 0) if row else 0
            else:
                try:
                    new_rows = conn.execute(
                        "SELECT session_id, timestamp FROM messages WHERE id > ? AND " + _UT_PLAIN_USER +
                        " ORDER BY id ASC", (wm,)).fetchall()
                    for sid2, ts in new_rows:
                        if sid2 is not None and ts is not None:
                            known[str(sid2)] = float(ts)
                    r2 = conn.execute("SELECT MAX(id) FROM messages").fetchone()
                    wm = max(wm, int(r2[0] or 0) if r2 else wm)
                except sqlite3.Error:
                    pass
                for sid in ids + extra:
                    if sid not in known:
                        known[sid] = _ut_backfill(conn, sid)
            out = {}
            for sid in ids + extra:
                ts = known.get(sid) or 0.0
                if ts:
                    out[sid] = ts
            _UT["wm"] = wm
            _UT["all"] = {sid: out[sid] for sid in ids if sid in out}
            _UT["at"] = time.time()
            return {"times": out, "at": _UT["at"]}
        except sqlite3.Error:
            return {"times": {}, "at": now}
        finally:
            conn.close()


def _search_snippet(content, tokens, ql) -> str:
    """Кусок текста вокруг совпадения с маркерами \\x01..\\x02 (без переводов строк).

    Считаем сами, а не через FTS snippet(): snippet() для сотни строк стоит
    сотни миллисекунд, а на 20 найденных сообщениях — доли миллисекунды.
    """
    text = " ".join(str(content or "").split())
    if not text:
        return ""
    low = text.lower()
    pos, mlen = -1, 0
    for t in tokens:
        i = low.find(t.lower())
        if i >= 0 and (pos < 0 or i < pos):
            pos, mlen = i, len(t)
    if pos < 0:
        i = low.find(ql)
        if i >= 0:
            pos, mlen = i, len(ql)
    if pos < 0:
        return text[:180] + ("…" if len(text) > 180 else "")
    start = pos
    while start > 0 and text[start - 1].isalnum():
        start -= 1
    a = max(0, start - 70)
    b = min(len(text), pos + mlen + 90)
    return (("…" if a > 0 else "") + text[a:pos] + "\x01" + text[pos:pos + mlen] + "\x02"
            + text[pos + mlen:b] + ("…" if b < len(text) else ""))


def search_payload(q: str, limit: int = 20) -> dict:
    """Поиск по видимым чатам: сообщения (FTS5) + название + id.

    Возвращает {'q':..., 'results':[{id,title,snippet,role,started_at,last_active}]}.
    Одна строка на сессию: совпадения по названию/id идут первыми, остальные — по
    свежести. Маркеры совпадения в сниппете — \x01 (начало) и \x02 (конец):
    клиент экранирует строку и только потом превращает их в <mark>.
    """
    q = " ".join(str(q or "").split())[:200]
    try:
        limit = max(1, min(int(limit or 20), 50))
    except (TypeError, ValueError):
        limit = 20
    out = {"q": q, "results": []}
    if len(q) < SEARCH_MIN_CHARS:
        return out
    if not os.path.exists(STATE_DB):
        return out
    ql = q.lower()
    tokens = re.findall(r"\w+", q, re.UNICODE)[:8]
    hidden = tuple(sorted(HIDDEN_SOURCES))
    marks = ",".join("?" * len(hidden))
    conn = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=2.0)
    try:
        # видимых сессий ~490 — забираем все и фильтруем по названию в Python:
        # SQLite LIKE/lower() не понимает регистр кириллицы.
        vis = {}
        for sid, title, started_at, last_act in conn.execute(
                f"SELECT id, title, started_at, last_activity_at FROM sessions "
                f"WHERE source NOT IN ({marks}) AND COALESCE(archived,0)=0 "
                f"AND COALESCE(hidden,0)=0 AND COALESCE(message_count,0)>0", hidden):
            sid = str(sid or "")
            if not sid:
                continue
            title = str(title or "")
            ts = max(float(last_act or 0), float(started_at or 0))
            vis[sid] = {"title": title, "started_at": float(started_at or 0), "ts": ts}
        if not vis:
            return out

        # 1) совпадения по названию и id
        head = {}
        for sid, row in vis.items():
            title = str(row["title"])
            if ql in title.lower() or ql in sid.lower():
                # название и так в строке результата — сниппет не дублируем;
                # для совпадения по id показываем сам id
                sn = "" if ql in title.lower() else f"ID: {sid}"
                head[sid] = {"id": sid, "title": title, "snippet": sn,
                             "role": "", "started_at": row["started_at"],
                             "last_active": row["ts"], "_hit": "title"}

        # 2) совпадения по тексту сообщений (слова/префиксы, как в ядре).
        # Сначала дёшево находим id сообщений (без snippet()), потом текст — только
        # для тех сессий, что попадут в выдачу.
        body = {}
        hit_msg = {}
        if tokens:
            fts_q = " ".join(t + "*" for t in tokens)
            try:
                rows = conn.execute(
                    "SELECT m.session_id, m.id, m.timestamp "
                    "FROM messages_fts "
                    "JOIN messages m ON m.id = messages_fts.rowid "
                    "JOIN sessions s ON s.id = m.session_id "
                    f"WHERE messages_fts MATCH ? AND m.role <> 'tool' "
                    f"  AND s.source NOT IN ({marks}) AND COALESCE(s.archived,0)=0 "
                    f"  AND COALESCE(s.hidden,0)=0 AND COALESCE(s.message_count,0)>0 "
                    f"LIMIT {SEARCH_HIT_SCAN}", (fts_q, *hidden)).fetchall()
            except sqlite3.Error:
                rows = []
            for sid, mid, ts in rows:
                sid = str(sid or "")
                row = vis.get(sid)
                if not row:
                    continue
                ts = float(ts or 0)
                prev = hit_msg.get(sid)
                if prev is None or ts >= prev[1]:
                    hit_msg[sid] = (int(mid), ts)
                body[sid] = {"id": sid, "title": str(row["title"]), "snippet": "",
                             "role": "", "started_at": row["started_at"],
                             "last_active": row["ts"], "_hit": "message"}

        def sort_key(it):
            return (0 if it.get("_hit") == "title" else 1,
                    -float(it.get("last_active") or 0))

        merged = list(head.values()) + [b for sid, b in body.items() if sid not in head]
        merged.sort(key=sort_key)
        chosen = merged[:limit]
        need = [hit_msg[it["id"]][0] for it in chosen
                if it["id"] in hit_msg and hit_msg[it["id"]][0]]
        if need:
            qm = ",".join("?" * len(need))
            texts = {}
            for mid, content in conn.execute(
                    f"SELECT id, content FROM messages WHERE id IN ({qm})", need):
                texts[int(mid)] = content
            for it in chosen:
                hm = hit_msg.get(it["id"])
                if hm:
                    it["snippet"] = _search_snippet(texts.get(hm[0]), tokens, ql)
        for it in chosen:
            it.pop("_hit", None)
        out["results"] = chosen
        return out
    finally:
        conn.close()


# ── WebSocket-прокси к гейтвею (/ws на нашем же порту) ────────────────────────
# Зачем прокси, а не прямое подключение браузера к 9120: у гейтвея тикет
# одноразовый и живёт 30 с (его выдаёт `hermes gateway attach --json` —
# локальная команда, из браузера её не вызвать), а сам слушатель живёт только
# на 127.0.0.1. Здесь мы берём тикет на каждое соединение, держим WS до
# гейтвея и пробрасываем кадры как есть — браузер видит обычный сокет на
# своём же origin :8080, без CORS и без пароля.
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
HERMES_BIN = os.environ.get("HERMES_BIN") or shutil.which("hermes") or os.path.expanduser("~/.local/bin/hermes")
# Кеш метаданных гейтвея: URL, протоколы, profile_id/instance_id.
# Тикет одноразовый, поэтому его всегда берём свежим — по control-сокету напрямую
# (миллисекунды). `hermes gateway attach --json` на этой машине стартует ~12 с
# (тяжёлый импорт CLI), поэтому он только для первого знакомства и для сверки.
_GW = {"lock": threading.Lock(), "meta": None, "fresh_ticket": None}


def _ws_accept(key: str) -> str:
    return base64.b64encode(hashlib.sha1((key + _WS_GUID).encode()).digest()).decode()


def _control_socket_path() -> str | None:
    """Путь control-сокета гейтвея профиля: gateway.sock или указатель gateway.sock.path."""
    direct = os.path.join(HERMES_HOME_DIR, "gateway.sock")
    try:
        if stat.S_ISSOCK(os.lstat(direct).st_mode):
            return direct
    except OSError:
        pass
    try:
        with open(direct + ".path", encoding="utf-8") as fh:
            path = fh.read().strip()
        return path or None
    except OSError:
        return None


def _control_call(verb: str, params: dict | None = None, timeout: float = 5.0) -> dict:
    """Один JSON-запрос в control-сокет гейтвея (мс, без запуска CLI). Возвращает result."""
    path = _control_socket_path()
    if not path:
        raise RuntimeError("нет control-сокета")
    req = {"protocol": 1, "id": 1, "verb": verb}
    if params:
        req["params"] = params
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(path)
        sock.sendall((json.dumps(req) + "\n").encode())
        data = bytearray()
        while b"\n" not in data:
            chunk = sock.recv(4096)
            if not chunk or len(data) + len(chunk) > 65536:
                break
            data.extend(chunk)
    finally:
        sock.close()
    reply = json.loads(bytes(data).split(b"\n", 1)[0].decode("utf-8", "replace"))
    res = reply.get("result") if isinstance(reply.get("result"), dict) else reply
    if reply.get("ok") is False or reply.get("error"):
        raise RuntimeError(f"control {verb}: " + json.dumps(reply.get("error") or reply, ensure_ascii=False)[:120])
    return res


def _mint_ticket(meta: dict) -> str:
    """Одноразовый тикет на /api/ws."""
    res = _control_call("session-ticket", {"profile_id": meta["profile_id"],
                                           "instance_id": meta["instance_id"], "purpose": "interactive"})
    ticket = res.get("ticket")
    if not isinstance(ticket, str) or not ticket:
        raise RuntimeError("тикет не выдан")
    return ticket


def _identify_meta() -> dict:
    """Адрес /api/ws и личность гейтвея из control-сокета (identify)."""
    ident = _control_call("identify")
    origin = str(ident.get("api_origin") or "http://127.0.0.1:9120")
    profiles = ident.get("served_profiles") or []
    profile_id = (profiles[0].get("profile_id") if profiles and isinstance(profiles[0], dict) else None) or HERMES_HOME_DIR
    instance_id = ident.get("instance_id")
    if not instance_id:
        raise RuntimeError("identify без instance_id")
    url = ("wss://" if origin.startswith("https://") else "ws://") + origin.split("://", 1)[-1].rstrip("/") + "/api/ws"
    return {"url": url, "proto": ["hermes-gateway-v1"], "profile_id": profile_id, "instance_id": instance_id}


def ws_grant() -> tuple[str, list[str]] | None:
    """(url, protocols) для /api/ws; тикет всегда свежий и одноразовый."""
    with _GW["lock"]:
        meta = _GW["meta"]
    if not meta or time.time() - _GW.get("at", 0.0) > 300:
        try:
            meta = _identify_meta()
            with _GW["lock"]:
                _GW["meta"] = meta
                _GW["at"] = time.time()
        except Exception as exc:  # noqa: BLE001
            dbg(f"ws identify: {type(exc).__name__}: {exc}")
            meta = meta or None
    if meta:
        try:
            return meta["url"], meta["proto"] + ["hermes-gateway-ticket." + _mint_ticket(meta)]
        except Exception as exc:  # noqa: BLE001 — гейтвей мог перезапуститься
            dbg(f"ws тикет: {type(exc).__name__}: {exc}")
            with _GW["lock"]:
                _GW["meta"] = None
    # запасной путь: CLI (медленно, ~12 с, зато сам находит профиль и поднимает гейтвей)
    attach = gateway_attach()
    if not attach:
        return None
    proto = [p for p in attach["protocols"] if "ticket" not in p]
    ep = attach.get("endpoint") or {}
    meta = {"url": attach["url"], "proto": proto,
            "profile_id": ep.get("profile_id"), "instance_id": ep.get("instance_id")}
    ticket = attach.get("ticket") or ""
    if not ticket:
        try:
            ticket = _mint_ticket(meta)
        except Exception as exc:  # noqa: BLE001
            dbg(f"ws тикет (после attach): {exc}")
            return None
    with _GW["lock"]:
        _GW["meta"] = meta
        _GW["at"] = time.time()
    return attach["url"], proto + ["hermes-gateway-ticket." + ticket]


def gateway_attach() -> dict | None:
    """Одноразовый тикет + адрес /api/ws (локальный вызов CLI, ~1-2 с)."""
    try:
        out = subprocess.run([HERMES_BIN, "gateway", "attach", "--json"], cwd=os.path.expanduser("~"),
                             capture_output=True, text=True, timeout=60)
        if out.returncode != 0:
            dbg(f"attach rc={out.returncode} {out.stderr.strip()[-120:]}")
            return None
        data = json.loads(out.stdout)
        if not data.get("url") or not data.get("protocols"):
            dbg("attach: нет url/protocols")
            return None
        return data
    except Exception as exc:  # noqa: BLE001 — прокси не должен падать из-за CLI
        dbg(f"attach err {type(exc).__name__}: {exc}")
        return None


def _ws_read(reader):
    """Одно сообщение от браузера (с учётом фрагментации) -> (opcode, bytes) | None.

    None = соединение закрыто/битое. Control-кадры (close/ping/pong) отдаём
    как есть, data-кадры склеиваем до FIN.
    """
    chunks = []
    while True:
        head = reader.read(2)
        if not head or len(head) < 2:
            return None
        b1, b2 = head[0], head[1]
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        ln = b2 & 0x7F
        if ln == 126:
            ext = reader.read(2)
            if len(ext) < 2:
                return None
            ln = struct.unpack(">H", ext)[0]
        elif ln == 127:
            ext = reader.read(8)
            if len(ext) < 8:
                return None
            ln = struct.unpack(">Q", ext)[0]
        mask = reader.read(4) if masked else b""
        data = reader.read(ln) if ln else b""
        if ln and len(data) < ln:
            return None
        if masked and mask:
            data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
        if opcode >= 0x8:      # control-кадр — не фрагментируется
            return opcode, data
        chunks.append(data)
        if fin:
            return 0x1, b"".join(chunks)


def _ws_write(sock: socket.socket, lock: threading.Lock, opcode: int, payload) -> None:
    """Кадр сервер->клиент (без маски, FIN=1)."""
    if isinstance(payload, str):
        payload = payload.encode()
    n = len(payload)
    head = bytearray([0x80 | opcode])
    if n < 126:
        head.append(n)
    elif n < 65536:
        head.append(126)
        head += struct.pack(">H", n)
    else:
        head.append(127)
        head += struct.pack(">Q", n)
    with lock:
        sock.sendall(bytes(head) + payload)


def _ws_bridge(handler) -> None:
    """Двусторонний проброс: браузер <-> наш :8080/ws <-> гейтвей /api/ws."""
    try:
        from websockets.sync.client import connect as ws_connect
    except Exception as exc:  # noqa: BLE001
        dbg(f"ws: нет websockets ({exc})")
        handler.send_error(503, "websockets module missing")
        return

    key = handler.headers.get("Sec-WebSocket-Key") or ""
    if not key:
        handler.send_error(400, "Sec-WebSocket-Key missing")
        return

    grant = ws_grant()
    if not grant:
        handler.send_error(503, "gateway attach failed")
        return
    try:
        up = ws_connect(grant[0], subprotocols=grant[1], open_timeout=15, max_size=None)
    except Exception as exc:  # noqa: BLE001 — гейтвей могли перезапустить (другой порт)
        dbg(f"ws upstream connect err {type(exc).__name__}: {exc}")
        with _GW["lock"]:
            _GW["meta"] = None
        grant2 = ws_grant()
        try:
            if not grant2:
                raise exc
            up = ws_connect(grant2[0], subprotocols=grant2[1], open_timeout=15, max_size=None)
        except Exception as exc2:  # noqa: BLE001
            dbg(f"ws upstream connect err2 {type(exc2).__name__}: {exc2}")
            handler.send_error(503, "gateway websocket refused")
            return

    conn = handler.connection
    conn.sendall((
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {_ws_accept(key)}\r\n\r\n"
    ).encode())
    handler.close_connection = True
    dbg(f"ws open {handler.client_address[0]} ua={handler._ua()}")

    wlock = threading.Lock()
    stop = threading.Event()

    def up_to_browser() -> None:
        try:
            for msg in up:
                _ws_write(conn, wlock, 0x2 if isinstance(msg, bytes) else 0x1, msg)
        except Exception as exc:  # noqa: BLE001 — обрыв это нормальное событие
            dbg(f"ws upstream closed {type(exc).__name__}: {str(exc)[:80]}")
        finally:
            stop.set()
            with contextlib.suppress(Exception):
                _ws_write(conn, wlock, 0x8, b"")
            with contextlib.suppress(Exception):
                conn.shutdown(socket.SHUT_RDWR)

    threading.Thread(target=up_to_browser, daemon=True).start()

    try:
        while not stop.is_set():
            frame = _ws_read(handler.rfile)
            if frame is None:
                break
            opcode, data = frame
            if opcode == 0x8:                      # close
                break
            if opcode == 0x9:                      # ping -> pong
                with contextlib.suppress(Exception):
                    _ws_write(conn, wlock, 0xA, data)
                continue
            if opcode == 0xA:                      # pong
                continue
            try:
                if opcode == 0x1:
                    up.send(data.decode("utf-8", "replace"))
                else:
                    up.send(data)
            except Exception as exc:  # noqa: BLE001
                dbg(f"ws upstream send err {type(exc).__name__}: {str(exc)[:80]}")
                break
    finally:
        stop.set()
        with contextlib.suppress(Exception):
            up.close()
        with contextlib.suppress(Exception):
            conn.shutdown(socket.SHUT_RDWR)
        dbg(f"ws closed {handler.client_address[0]}")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=CLIENT, **kwargs)

    def _json(self, obj, code=200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode()
        self._cache_done = True
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _local_only(self) -> bool:
        if is_local(self.client_address[0]):
            return True
        self.send_error(403, "local network only")
        return False

    def do_GET(self):
        self._cache_done = False
        path = self.path.split("?")[0]
        if path in ("/", "/index.html"):
            dbg(f"page {self.client_address[0]} ua={self._ua()}")
        if path == "/ws":
            if not self._local_only():
                dbg(f"ws DENIED {self.client_address[0]} ua={self._ua()}")
                return
            if (self.headers.get("Upgrade") or "").lower() != "websocket":
                self._json({"error": "websocket only"}, 426)
                return
            _ws_bridge(self)
            return
        if path == "/session.json":
            dbg(f"session.json {self.client_address[0]} ua={self._ua()}")
            if not self._local_only():
                return
            key = read_key()
            if not key:
                self.send_error(503, "API_SERVER_KEY not configured")
                return
            self._json({"key": key, "port": API_PORT})
            return
        if path == "/sessions":
            if not self._local_only():
                return
            body, age, err = sessions_payload()
            if body is None:
                # кеш не наполнился — пусть клиент идёт в API напрямую
                self._json({"error": "sessions cache is empty"}, 503)
                return
            raw = json.dumps(body, ensure_ascii=False).encode()
            self._cache_done = True
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Sessions-Age", "%.2f" % age if age is not None else "-")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if path == "/read-state":
            if not self._local_only():
                return
            self._json(read_state_payload())
            return
        if path == "/projects":
            if not self._local_only():
                return
            self._json(projects_payload())
            return
        if path == "/user-times":
            if not self._local_only():
                return
            self._json(user_times_payload())
            return
        if path == "/projects/sessions":
            if not self._local_only():
                return
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            pid = (q.get("project") or [""])[0].strip()
            body = project_sessions_payload(pid) if pid else None
            if body is None:
                self._json({"error": "unknown project"}, 404)
            else:
                self._json(body)
            return
        if path == "/sessions/search":
            if not self._local_only():
                return
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            q = (qs.get("q") or [""])[0]
            lim = (qs.get("limit") or ["20"])[0]
            try:
                body = search_payload(q, int(lim))
            except sqlite3.Error:
                self._json({"error": "search unavailable"}, 503)
                return
            self._json(body)
            return
        if path == "/live":
            if not self._local_only():
                dbg(f"live DENIED {self.client_address[0]} ua={self._ua()}")
                return
            key = read_key()
            if not key:
                self.send_error(503, "API_SERVER_KEY not configured")
                return
            body = None
            with _cache_lock:
                if time.time() - _live_cache["at"] < LIVE_CACHE_S:
                    body = _live_cache["body"]
            if body is None:
                body = live_payload(key)
                with _cache_lock:
                    _live_cache["at"] = time.time()
                    _live_cache["body"] = body
            if time.time() - _live_log_at["t"] > 15:
                _live_log_at["t"] = time.time()
                dbg(f"live {self.client_address[0]} ua={self._ua()} "
                    f"runs={len(body.get('runs', []))} busy={len(body.get('busy', []))}")
            self._json(body)
            return
        if path == "/media":
            # MEDIA:-вложения ответа: локальный файл с диска отдаём только своей сети.
            if not self._local_only():
                return
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            fp, code, why = media_payload((qs.get("path") or [""])[0])
            if fp is None:
                self._json({"error": why}, code)
                return
            self._send_media(fp)
            return
        super().do_GET()

    def _send_media(self, fp: str) -> None:
        """Отдать файл из кеша. HTML/SVG/прочее непонятное — только скачиванием
        (application/octet-stream + attachment): иначе страница агента открылась бы
        на нашем origin и получила доступ к localStorage клиента."""
        import mimetypes
        try:
            st = os.stat(fp)
        except OSError:
            self._json({"error": "not found"}, 404)
            return
        ext = os.path.splitext(fp)[1].lower()
        inline = INLINE_MEDIA_TYPES.get(ext)
        if inline:
            ctype = inline
            disp = "inline"
        else:
            ctype = mimetypes.guess_type(fp)[0] or "application/octet-stream"
            disp = "attachment"
        name = os.path.basename(fp)
        etag = '"%x-%x"' % (int(st.st_mtime), st.st_size)
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "private, max-age=300")
            self.end_headers()
            return
        self._cache_done = True
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(st.st_size))
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", "private, max-age=300")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Disposition",
                         f"{disp}; filename*=UTF-8''{urllib.parse.quote(name)}")
        self.end_headers()
        try:
            with open(fp, "rb") as fh:
                while True:
                    chunk = fh.read(64 * 1024)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass                       # вкладку закрыли посреди картинки — не шум

    def do_POST(self):
        self._cache_done = False
        path = self.path.split("?")[0]
        if path == "/diag":
            # Приём клиентской диагностики (рендеры/прыжки скролла/тихие перечитки):
            # пишем JSON-строки в UI_DIAG (по умолчанию ui-diag.log рядом), чтобы разбирать «моргания»
            # без консоли на устройстве пользователя.
            if not self._local_only():
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if length <= 0 or length > 65536:
                    raise ValueError
                raw = self.rfile.read(length)
                data = json.loads(raw or b"{}")
            except (ValueError, OSError):
                self._json({"error": "bad body"}, 400)
                return
            try:
                logp = UI_DIAG
                try:
                    if os.path.getsize(logp) > 4 * 1024 * 1024:
                        os.replace(logp, logp + ".1")
                except OSError:
                    pass
                rec = {"ts": time.time(), "ip": self.client_address[0],
                       "ua": self._ua()[:120], "data": data}
                with open(logp, "a", encoding="utf-8") as f:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            except OSError:
                pass
            self._json({"ok": True})
            return
        if path != "/live/claim":
            self.send_error(404)
            return
        if not self._local_only():
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 4096:
                raise ValueError
            data = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, OSError):
            self._json({"error": "bad body"}, 400)
            return
        if not isinstance(data, dict):
            self._json({"error": "bad body"}, 400)
            return
        run_id = str(data.get("run_id") or "").strip()
        sid = str(data.get("session_id") or "").strip()
        if not _RUN_ID_RE.match(run_id) or not _SESSION_RE.match(sid):
            self._json({"error": "invalid run_id/session_id"}, 400)
            return
        dbg(f"claim {self.client_address[0]} ua={self._ua()} run={run_id} sid={sid}")
        with _live_lock:
            state = _load_live()
            state[run_id] = {"sid": sid, "t": time.time()}
            _save_live(state)
            with _cache_lock:
                _live_cache["at"] = 0.0  # следующий GET пересоберёт список
        self._json({"ok": True})

    def do_PATCH(self):
        """PATCH /api/sessions/{id} — прокси в api_server через тот же origin.

        Зачем прокси: api_server в CORS отдаёт только GET/POST/DELETE/OPTIONS,
        поэтому кросс-доменный PATCH из браузера режется на preflight (Safari
        показывает «Load failed»). Запрос со своего origin префлайта не требует,
        а ключ API подставляет сам serve.py (он и так читает его из .env).
        """
        self._cache_done = False
        path = self.path.split("?")[0]
        m = re.match(r"^/api/sessions/([^/]+)$", path)
        if not m:
            self.send_error(404)
            return
        if not self._local_only():
            return
        key = read_key()
        if not key:
            self.send_error(503, "API_SERVER_KEY not configured")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 8192:
                raise ValueError
            raw_body = self.rfile.read(length)
            json.loads(raw_body or b"{}")
        except (ValueError, OSError):
            self._json({"error": {"message": "bad body"}}, 400)
            return
        sid = urllib.parse.unquote(m.group(1))
        req = urllib.request.Request(
            f"{API}/api/sessions/{urllib.parse.quote(sid, safe='')}",
            data=raw_body, method="PATCH",
            headers={"Authorization": "Bearer " + key,
                     "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                status, raw = resp.status, resp.read()
        except urllib.error.HTTPError as exc:
            status, raw = exc.code, exc.read()
        except (urllib.error.URLError, OSError):
            self._json({"error": {"message": "api_server unavailable"}}, 502)
            return
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            data = {"error": {"message": "bad api response"}}
        try:
            if status < 400 and re.search(rb'"unread"', raw_body or b""):
                with _read_lock:
                    _read_cache["at"] = 0.0
                    _read_cache["body"] = None
        except Exception:
            pass
        self._json(data, status)

    def end_headers(self):
        if getattr(self, "_cache_done", False):
            # ответ уже сам поставил Cache-Control: no-store
            return super().end_headers()
        name = self.path.split("?")[0].lower()
        if name.endswith(".html") or name == "/":
            self.send_header("Cache-Control", "no-store, must-revalidate")
        elif name.endswith((".json", ".ico")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _ua(self) -> str:
        return (self.headers.get("User-Agent") or "-")[:60].replace(" ", "_")

    def log_message(self, fmt, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    with Server(("0.0.0.0", PORT), Handler) as httpd:
        print(f"static on :{PORT}, client={CLIENT}", flush=True)
        # прогреваем кеш: первая страница открывается уже с готовым списком
        _sessions_refresh_async()
        threading.Thread(target=ws_grant, daemon=True).start()   # и метаданные гейтвея для /ws
        httpd.serve_forever()
