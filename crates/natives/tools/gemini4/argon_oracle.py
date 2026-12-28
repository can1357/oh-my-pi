"""Gemini 4 content-token oracle: OpenRouter `usage.prompt_tokens` minus the fixed frame.

OpenRouter caps each model at 300 requests/minute. Argon, Hydrogen, Carbon and Neon
reproduced identical content counts on 40 discriminating probes, so requests rotate over
all four (each with its own measured frame and pacer) for 4x throughput.

Every result is cached in SQLite (`tools/cache/argon-probes.sqlite`, gitignored), so a
campaign resumes without paying twice. Requests are pinned to one provider endpoint,
generate one token, and stop at `budget_usd`. The `a` anchor is re-measured every
`anchor_every` paid probes; a changed frame aborts the campaign (do not pool counts).
"""

import json
import os
import random
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

NATIVES = Path(__file__).resolve().parents[2]
MODEL = "google/gemini-4-argon"
ENDPOINT = "google-vertex/global"
PROVIDER = "Google"
FRAME = 31  # prompt_tokens("a") == 32 and "a" is one token
# (model, frame): frame = prompt_tokens("a") - 1, measured per model.
LANES = [("google/gemini-4-argon", 31), ("google/gemini-4-hydrogen", 31), ("google/gemini-4-carbon", 31),
         ("google/gemini-4-neon", 34)]
PER_LANE_INTERVAL = 60 / 290  # stay under OpenRouter's 300 requests/minute per model
TRANSIENT = {408, 425, 429, 500, 502, 503, 504, 520, 524, 529}


class OracleError(RuntimeError):
    pass


class Oracle:
    def __init__(self, db=NATIVES / "tools/cache/argon-probes.sqlite", budget_usd=40.0, workers=24, anchor_every=500):
        self.key = os.environ.get("OPENROUTER_API_KEY") or ""
        Path(db).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(db, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("CREATE TABLE IF NOT EXISTS probe(text TEXT PRIMARY KEY, tokens INTEGER NOT NULL, prompt INTEGER NOT NULL, cost REAL NOT NULL, created INTEGER NOT NULL)")
        self.db.execute("CREATE TABLE IF NOT EXISTS anchor(at INTEGER NOT NULL, prompt INTEGER NOT NULL, cost REAL NOT NULL)")
        self.lock = threading.RLock()  # one sqlite connection, shared by every worker
        self.budget = budget_usd
        self.workers = workers
        self.anchor_every = anchor_every
        self.paid_since_anchor = 0
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {self.key}", "Content-Type": "application/json"})
        adapter = requests.adapters.HTTPAdapter(pool_connections=workers, pool_maxsize=workers)
        self.session.mount("https://", adapter)
        self.next_slot = {model: 0.0 for model, _ in LANES}
        self.frames = dict(LANES)

    def _lane(self):
        """Reserve the earliest request slot across lanes; sleeps until it opens."""
        with self.lock:
            model = min(self.next_slot, key=self.next_slot.get)
            start = max(time.monotonic(), self.next_slot[model])
            self.next_slot[model] = start + PER_LANE_INTERVAL
        time.sleep(max(0.0, start - time.monotonic()))
        return model

    def _backoff(self, model, seconds):
        with self.lock:
            self.next_slot[model] = max(self.next_slot[model], time.monotonic() + seconds)

    def spent(self):
        with self.lock:
            a = self.db.execute("SELECT COALESCE(SUM(cost),0) FROM probe").fetchone()[0]
            b = self.db.execute("SELECT COALESCE(SUM(cost),0) FROM anchor").fetchone()[0]
        return a + b

    def cached(self, text):
        with self.lock:
            row = self.db.execute("SELECT tokens FROM probe WHERE text=?", (text,)).fetchone()
        return None if row is None else row[0]

    def seed(self, text, prompt, cost=0.0, created=0):
        """Record an already-paid observation on the same route."""
        with self.lock:
            self.db.execute("INSERT OR IGNORE INTO probe VALUES(?,?,?,?,?)", (text, prompt - FRAME, prompt, cost, created))

    def _post(self, text, model=None):
        """(content tokens, cost, created), or "empty"/"blocked"."""
        if not self.key:
            raise OracleError("Set OPENROUTER_API_KEY")
        last = ""
        for attempt in range(12):
            lane = model or self._lane()
            body = json.dumps({"model": lane, "messages": [{"role": "user", "content": text}], "max_tokens": 1,
                               "provider": {"only": [ENDPOINT], "allow_fallbacks": False}})
            try:
                r = self.session.post("https://openrouter.ai/api/v1/chat/completions", data=body, timeout=(10, 120), allow_redirects=False)
            except requests.RequestException as e:
                last = type(e).__name__
                time.sleep(min(60, 2 ** attempt) * (0.5 + random.random()))
                continue
            last = f"HTTP {r.status_code}: {r.text[:300]}"
            if r.status_code in TRANSIENT:
                self._backoff(lane, 5 + 5 * random.random())
                continue
            if r.status_code == 400 and "cannot be empty" in r.text:
                return "empty"  # Vertex rejects whitespace-only content; nothing is billed
            if r.status_code == 403 and "blocked the request" in r.text:
                return "blocked"  # prompt safety filter; no count is reported
            if r.status_code != 200:
                raise OracleError(f"OpenRouter HTTP {r.status_code}: {r.text[:200]}")
            j = r.json()
            if "blocked the request" in json.dumps(j.get("error") or {}):
                return "blocked"
            if "error" in j:
                time.sleep(min(60, 2 ** attempt) * (0.5 + random.random()))
                continue
            u = j.get("usage") or {}
            if j.get("model") != lane or j.get("provider") != PROVIDER or not isinstance(u.get("prompt_tokens"), int):
                raise OracleError(f"Unexpected response route/usage: {json.dumps(j)[:300]}")
            return u["prompt_tokens"] - self.frames[lane], float(u.get("cost") or 0), int(j.get("created") or 0)
        raise OracleError(f"Transient failures persisted; stopped. Last: {last}")

    def _check_anchor(self):
        for model, frame in LANES:
            tokens, cost, created = self._post("a", model)
            with self.lock:
                self.db.execute("INSERT INTO anchor VALUES(?,?,?)", (created, tokens + frame, cost))
            if tokens != 1:
                raise OracleError(f"Frame drift on {model}: prompt_tokens('a') = {tokens + frame}; stop and recalibrate")

    def _measure(self, text):
        hit = self.cached(text)
        if hit is not None:
            return hit
        with self.lock:
            if self.spent() >= self.budget:
                raise OracleError(f"Budget ${self.budget} reached")
            self.paid_since_anchor += 1
            check = self.paid_since_anchor >= self.anchor_every
            if check:
                self.paid_since_anchor = 0
        if check:
            self._check_anchor()
        result = self._post(text)
        tokens, cost, created = ({"empty": -1, "blocked": -2}[result], 0.0, 0) if isinstance(result, str) else result
        with self.lock:
            self.db.execute("INSERT OR IGNORE INTO probe VALUES(?,?,?,?,?)", (text, tokens, tokens + FRAME, cost, created))
        return tokens

    def count(self, texts):
        """Content tokens per text: 0 for "", -1 if rejected as empty, -2 if blocked by the safety filter."""
        unique = [t for t in dict.fromkeys(texts) if t and self.cached(t) is None]
        if unique:
            with ThreadPoolExecutor(self.workers) as pool:
                list(pool.map(self._measure, unique))
        return [0 if not t else self.cached(t) for t in texts]

    def one(self, text):
        return self.count([text])[0]
