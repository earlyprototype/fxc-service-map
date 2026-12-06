#!/usr/bin/env python3
"""
FXC Service Map dev server with an optional AI Service Finder.

Serves the static map assets on loopback. POST /api/chat asks a provider to
match a client's need to a service in the catalogue.

The optional provider configuration lives in ~/.config/fxc-service-map/chat_config.json.
The map works without it.

Run python chat_server.py and open http://127.0.0.1:8020/?chat=local.
"""

import json
import os
import stat
import urllib.request
from contextlib import ExitStack
from datetime import timezone
from email.utils import parsedate_to_datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SITE = Path(__file__).resolve().parent
HOST = "127.0.0.1"
PORT = 8020

MAX_BODY_BYTES = 65536
MAX_MESSAGE_CHARS = 6000
MAX_HISTORY_MESSAGES = 8
MAX_OUTPUT_TOKENS = 1024
MAX_FOCUS_SERVICES = 12

PUBLIC_ASSETS = {
    "/index.html",
    "/chat.js",
    "/chat.css",
    "/_data/entities.json",
    "/vendor/vis-network.min.js",
}


def read_catalogue():
    with open_regular_file(SITE / "_data" / "entities.json", public_asset=True) as stream:
        return json.load(stream)


def build_catalogue(data=None, *, hide_out_of_stock=False):
    if data is None:
        data = read_catalogue()
    cat = {c["id"]: c["label"] for c in data["categories"]}
    pil = {p["id"]: p["label"] for p in data["pillars"]}
    par = {p["id"]: p for p in data["partners"]}
    lines = []
    for s in data["services"]:
        if hide_out_of_stock and s.get("availability") == "OutOfStock":
            continue
        p = par[s["partner"]]
        soft = f" / {cat[s['soft']]}" if s.get("soft") else ""
        avail = s.get("availability", "Unknown")
        lines.append(
            f"- {s['label']} | partner: {p['label']} ({p['contact']}) | "
            f"category: {cat[s['category']]}{soft} | pillar: {pil[s['pillar']]} | "
            f"availability: {avail} | {s['desc']} | {s['url']}"
        )
    return "\n".join(lines), len(lines)


SYSTEM_PROMPT_RULES = (
    "You are the FactoryXChange 2.0 Service Finder. You help a Digital Strategist match a "
    "manufacturing SME's need to the right FXC partner service.\n"
    "Rules:\n"
    "- Recommend ONLY services from the catalogue below. Never invent services, partners, or prices.\n"
    "- Name the exact service and its delivering partner, and include the FXC page link.\n"
    "- Prefer 1-3 strong matches over a long list. Say briefly why each fits.\n"
    "- Note availability when relevant; never recommend an OutOfStock service when out-of-stock items are hidden.\n"
    "- If nothing fits well, say so plainly and point to the closest category or partner.\n"
    "- Be concise and practical. You are signposting, not selling.\n\n"
)


def build_focus_block(focus_ids, data=None, *, selected_id=None, hide_out_of_stock=False):
    """Full-detail block for focused services, prioritising selected_id and capping at 12.

    Price is deliberately excluded.
    """
    raw = []
    if isinstance(selected_id, str) and selected_id:
        raw.append(selected_id)
    if isinstance(focus_ids, list):
        raw.extend(focus_ids)
    if not raw:
        return ""
    if data is None:
        data = read_catalogue()
    par = {p["id"]: p for p in data["partners"]}
    by_id = {s["id"]: s for s in data["services"]}

    chosen = []
    seen = set()
    for sid in raw:
        if not isinstance(sid, str) or sid in seen:
            continue
        svc = by_id.get(sid)
        if not svc:
            continue
        if hide_out_of_stock and svc.get("availability") == "OutOfStock":
            continue
        seen.add(sid)
        chosen.append(svc)
        if len(chosen) >= MAX_FOCUS_SERVICES:
            break

    if not chosen:
        return ""
    lines = ["FOCUSED SERVICES (full detail):"]
    for s in chosen:
        p = par[s["partner"]]
        tag = " [SELECTED BY USER]" if s["id"] == selected_id else ""
        lines.append(
            f"- {s['label']}{tag} | partner: {p['label']} | "
            f"availability: {s.get('availability', 'Unknown')} | "
            f"duration: {s.get('duration', '')} | service lead: {s.get('service_lead', '')}\n"
            f"  {s.get('full', '')}"
        )
    return "\n".join(lines)


def _trim_messages(messages):
    """Validate and trim history to MAX_HISTORY_MESSAGES starting strictly on a user turn.

    Oversized user messages are rejected; oversized historical assistant replies are
    gracefully truncated to MAX_MESSAGE_CHARS so a verbose provider turn never blocks
    follow-up questions.
    """
    if not isinstance(messages, list):
        return [], "messages must be a list"
    cleaned = []
    for m in messages:
        if not isinstance(m, dict):
            return [], "each message must be an object"
        role = m.get("role")
        text = m.get("text")
        if role not in ("user", "assistant"):
            return [], "each message needs role user or assistant"
        if not isinstance(text, str) or not text.strip():
            return [], "each message needs non-empty text"
        if len(text) > MAX_MESSAGE_CHARS:
            if role == "user":
                return [], f"each message must be {MAX_MESSAGE_CHARS} characters or fewer"
            text = text[:MAX_MESSAGE_CHARS]
        cleaned.append({"role": role, "text": text})
    sliced = cleaned[-MAX_HISTORY_MESSAGES:]
    while sliced and sliced[0]["role"] != "user":
        sliced = sliced[1:]
    return sliced, None


def _gemini_contents(messages):
    """Map the unified {role, text} history to Gemini's contents shape."""
    return [
        {"role": "model" if m.get("role") == "assistant" else "user",
         "parts": [{"text": m.get("text", "")}]}
        for m in messages
    ]


def _bound_reply(text):
    text = (text or "").strip()
    if len(text) > MAX_MESSAGE_CHARS:
        return text[: MAX_MESSAGE_CHARS - 3].rstrip() + "..."
    return text


def call_gemini(cfg, system_prompt, messages):
    model = cfg.get("model", "gemini-3.5-flash")
    url = (f"https://generativelanguage.googleapis.com/v1beta/models/"
           f"{model}:generateContent")
    body = {
        "system_instruction": {"parts": [{"text": system_prompt}]},
        "contents": _gemini_contents(messages),
        "generationConfig": {
            "maxOutputTokens": MAX_OUTPUT_TOKENS,
            "thinkingConfig": {"thinkingBudget": 0},
        },
    }
    out = _post_json(url, body, {
        "Content-Type": "application/json",
        "x-goog-api-key": cfg["api_key"],
    })
    return _bound_reply(out["candidates"][0]["content"]["parts"][0]["text"])


def call_anthropic(cfg, system_prompt, messages):
    body = {
        "model": cfg.get("model", "claude-sonnet-5"),
        "max_tokens": MAX_OUTPUT_TOKENS,
        "system": system_prompt,
        "messages": [{"role": m.get("role", "user"), "content": m.get("text", "")}
                     for m in messages],
    }
    out = _post_json("https://api.anthropic.com/v1/messages", body, {
        "content-type": "application/json",
        "x-api-key": cfg["api_key"],
        "anthropic-version": "2023-06-01",
    })
    return _bound_reply(out["content"][0]["text"])


PROVIDERS = {"gemini": call_gemini, "anthropic": call_anthropic}


def _post_json(url, body, headers):
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), method="POST")
    for name, value in headers.items():
        req.add_unredirected_header(name, value)
    with urllib.request.urlopen(req, timeout=45) as r:
        return json.loads(r.read().decode("utf-8"))


def _last_user_text(messages):
    for m in reversed(messages or []):
        if m.get("role") == "user":
            return (m.get("text") or "").strip()
    return ""


def _open_posix(path, flags):
    directory_flags = getattr(os, "O_PATH", getattr(os, "O_SEARCH", os.O_RDONLY))
    directory_flags |= os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as directories:
        parent = None
        path = Path(path)
        for part in path.parts[:-1]:
            parent = os.open(part, directory_flags, dir_fd=parent)
            directories.callback(os.close, parent)
        return os.open(path.name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)


def _windows_handle_matches(stream, path):
    import ctypes
    import msvcrt
    from ctypes.wintypes import HANDLE

    handle = HANDLE(msvcrt.get_osfhandle(stream.fileno()))
    name = ctypes.create_unicode_buffer(32768)
    length = ctypes.windll.kernel32.GetFinalPathNameByHandleW(handle, name, len(name), 0)
    if not 0 < length < len(name):
        return False
    expected = str(path)
    if not expected.startswith("\\\\?\\"):
        if expected.startswith("\\\\"):
            expected = "UNC\\" + expected[2:]
        expected = "\\\\?\\" + expected
    return name.value == expected


def open_regular_file(path, *, public_asset=False):
    """Open an absolute canonical path and verify the file before reading any bytes."""
    opener = None if os.name == "nt" else _open_posix
    with ExitStack() as cleanup:
        stream = cleanup.enter_context(open(path, "rb", opener=opener))
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise OSError("Expected a regular file")
        if public_asset and info.st_nlink != 1:
            raise OSError("Expected a single link to the public asset")
        if os.name == "nt" and not _windows_handle_matches(stream, path):
            raise OSError("Unexpected file location")
        cleanup.pop_all()
        return stream


def load_config():
    try:
        path = (Path.home() / ".config" / "fxc-service-map" / "chat_config.json").resolve(strict=True)
        if SITE in path.parents:
            return None
        with open_regular_file(path) as stream:
            cfg = json.load(stream)
        return cfg if isinstance(cfg, dict) else None
    except (OSError, RuntimeError, ValueError):
        return None


def answer_question(messages, focus_ids, *, selected_id=None, hide_out_of_stock=False):
    """Return (reply_text, limited_bool) so degraded replies never enter client history."""
    question = _last_user_text(messages)
    if not question:
        return (
            "Ask me what a client needs, for example help with NIS2 compliance, "
            "trialling AI vision inspection, or funding options.",
            True,
        )
    trimmed, err = _trim_messages(messages)
    if err or not trimmed:
        return f"Invalid conversation payload: {err or 'empty messages'}.", True

    cfg = load_config()
    if cfg is None:
        return (
            "AI chat isn't configured yet. See the local chat setup in README.md. "
            "The map works without it.",
            True,
        )
    try:
        fn = PROVIDERS.get(cfg.get("provider", "gemini"))
        if not fn or not cfg.get("api_key") or "PASTE" in cfg.get("api_key", ""):
            return 'chat_config.json needs a valid "provider" (gemini or anthropic) and "api_key".', True
        try:
            data = read_catalogue()
            catalogue, count = build_catalogue(data, hide_out_of_stock=hide_out_of_stock)
            filter_note = " (out-of-stock hidden)" if hide_out_of_stock else ""
            focus_block = build_focus_block(
                focus_ids,
                data,
                selected_id=selected_id,
                hide_out_of_stock=hide_out_of_stock,
            )
            system_prompt = (
                f"{SYSTEM_PROMPT_RULES}"
                f"CATALOGUE ({count} live services{filter_note}):\n"
                f"{catalogue}\n\n{focus_block}"
            )
        except OSError:
            return "The service catalogue is unavailable.", True
        return _bound_reply(fn(cfg, system_prompt, trimmed)), False
    except Exception:
        return "The AI provider could not complete the request. Check the key and model in chat_config.json.", True


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(SITE), **kwargs)

    def send_head(self):
        path = self.path.partition("?")[0]
        if path == "/":
            path = "/index.html"
        if path not in PUBLIC_ASSETS:
            self.send_error(404)
            return None
        with ExitStack() as cleanup:
            try:
                stream = cleanup.enter_context(open_regular_file(SITE / path[1:], public_asset=True))
            except OSError:
                self.send_error(404)
                return None
            info = os.fstat(stream.fileno())
            if self.is_not_modified(info.st_mtime):
                self.send_response(304)
                self.end_headers()
                return None
            self.send_response(200)
            self.send_header("Content-Type", self.guess_type(path))
            self.send_header("Content-Length", str(info.st_size))
            self.send_header("Last-Modified", self.date_time_string(info.st_mtime))
            self.end_headers()
            cleanup.pop_all()
            return stream

    def is_not_modified(self, mtime):
        since = self.headers.get("If-Modified-Since")
        if not since or "If-None-Match" in self.headers:
            return False
        try:
            date = parsedate_to_datetime(since)
            if date.tzinfo is None:
                date = date.replace(tzinfo=timezone.utc)
            return date.tzinfo is timezone.utc and int(mtime) <= date.timestamp()
        except (TypeError, ValueError, IndexError, OverflowError, OSError):
            return False

    def do_POST(self):
        if self.path != "/api/chat":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            self.send_error(400)
            return
        if length < 0 or length > MAX_BODY_BYTES:
            self.send_error(413)
            return
        try:
            payload_in = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(payload_in, dict):
                raise ValueError("body must be JSON object")
            messages = payload_in.get("messages", [])
            focus_ids = payload_in.get("focus", [])
            selected_id = payload_in.get("selected_id")
            hide_out_of_stock = bool(payload_in.get("hide_out_of_stock", False))
        except Exception:
            self.send_error(400)
            return
        reply_text, limited = answer_question(
            messages,
            focus_ids,
            selected_id=selected_id if isinstance(selected_id, str) else None,
            hide_out_of_stock=hide_out_of_stock,
        )
        body = {"reply": reply_text}
        if limited:
            body["limited"] = True
        payload = json.dumps(body).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ready = load_config() is not None
    print(f"FXC Service Map on http://{HOST}:{PORT}/index.html?chat=local")
    print(f"AI chat: {'configured' if ready else 'not configured (see README.md)'}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
