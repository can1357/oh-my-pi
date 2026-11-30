"""Find Gemini 4 Hydrogen's vocabulary additions: pieces Hydrogen bills as one token that model M splits.

    python3 additions.py evaluate                  # score M + additions.json on Hydrogen-only evidence
    python3 additions.py probe < texts.json        # measure a JSON list of texts (cached), print vs M
    python3 additions.py discover [--top N] [--dry-run] [--budget USD]
    python3 additions.py fit                       # re-score additions.json against every billed count
    python3 additions.py fetch-wiki [--per-lang N] # random Wikipedia intros as more candidate text
    python3 additions.py bill-wiki [--budget USD]  # measure each intro once; miscounted ones lead discovery

`discover`: every distinct adjacent pair of M's tokens is a candidate piece, first from the billed texts
the model still miscounts (natural text, words), then from unbilled Wikipedia intros (`fetch-wiki`), then
from UDHR translations and CPython's stdlib, each by frequency. Candidates are probed 64 at a time between U+0001 pads (neutral, 1 token
each). A group billed exactly at M's count holds no addition; any other group is bisected, its unprobed
half inferred as parent - probed half + 1 (the shared pad). A candidate found cheaper than M is
re-measured alone before it is accepted. Accepted pieces go to cache/hydrogen/additions.json at a merge
score just below their later-merging component (the earliest BPE could form them); the next round tests
the new pairs they create.

`fit`: an addition's score only matters inside texts containing its surface. The model is built once per
score level (LEVELS below the earliest score) with every addition at that level, and each addition takes
the level with the least absolute error over the billed texts containing it (ties keep the earliest).
Billed texts are the Hydrogen fixtures, words.json, and every campaign probe (a group probe is a text with
a count too).

Oracle: OpenRouter pinned to google-vertex/global, Hydrogen and Argon lanes (identical on 41/41 paired
probes), 290 requests/min each, max_tokens 1, content = prompt_tokens - 31. Every response is cached by
text in cache/hydrogen/campaign.sqlite with its lane, and spending stops at --budget USD.
"""

import argparse
import json
import os
import random
import sqlite3
import sys
import sysconfig
import threading
import time
import zipfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

HERE = Path(__file__).resolve().parent
NATIVES = HERE.parents[1]
sys.path.insert(0, str(NATIVES / "tools/gemini4"))
import hydrogen_boundaries as hb  # noqa: E402
import model_m  # noqa: E402

CACHE = NATIVES / "tools/cache/hydrogen"
DB = CACHE / "campaign.sqlite"
ADDITIONS = CACHE / "additions.json"
SCORES = CACHE / "scores.json"  # merge_order.py fit: {surface: score} for pieces shared with model M
UDHR = CACHE / "udhr/udhr_txt.zip"
WIKI = CACHE / "wiki.jsonl"
LANES = ("google/gemini-4-hydrogen", "google/gemini-4-argon")
FRAME = hb.FRAME
PAD = "\x01"
GROUP = 64
INTERVAL = 60 / 290  # per lane: OpenRouter allows 300 requests/minute per model
TRANSIENT = {408, 425, 429, 500, 502, 503, 504, 520, 524, 529}


class Oracle:
    """Billed content tokens per text, cached; None when the request is rejected or safety-blocked."""

    def __init__(self, budget: float, workers: int = 32):
        CACHE.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(DB, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS probe(text TEXT PRIMARY KEY, lane TEXT, status INTEGER, prompt INTEGER,"
            " cost REAL, created INTEGER)"
        )
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS candidate(surface TEXT PRIMARY KEY, left TEXT, right TEXT, base INTEGER,"
            " cost INTEGER, verified INTEGER, round INTEGER)"
        )
        self.lock = threading.RLock()
        self.next = dict.fromkeys(LANES, 0.0)
        self.budget = budget
        self.session = requests.Session()
        adapter = requests.adapters.HTTPAdapter(pool_connections=workers, pool_maxsize=workers)
        self.session.mount("https://", adapter)

    def spent(self) -> float:
        with self.lock:
            return self.db.execute("SELECT COALESCE(SUM(cost), 0) FROM probe").fetchone()[0]

    def cached(self, text: str):
        with self.lock:
            return self.db.execute("SELECT status, prompt FROM probe WHERE text = ?", (text,)).fetchone()

    def _lane(self) -> str:
        with self.lock:
            lane = min(self.next, key=self.next.get)
            start = max(time.monotonic(), self.next[lane])
            self.next[lane] = start + INTERVAL
        time.sleep(max(0.0, start - time.monotonic()))
        return lane

    def _post(self, text: str) -> tuple:
        last = ""
        for attempt in range(10):
            lane = self._lane()
            body = {
                "model": lane,
                "messages": [{"role": "user", "content": text}],
                "max_tokens": 1,
                "provider": {"only": ["google-vertex/global"], "allow_fallbacks": False},
            }
            try:
                r = self.session.post("https://openrouter.ai/api/v1/chat/completions", json=body, timeout=(10, 120),
                                      allow_redirects=False,
                                      headers={"Authorization": f"Bearer {os.environ['OPENROUTER_API_KEY']}"})
            except requests.RequestException as e:
                last = type(e).__name__
                time.sleep(min(60, 2**attempt) * (0.5 + random.random()))
                continue
            last = f"HTTP {r.status_code}: {r.text[:200]}"
            if r.status_code in TRANSIENT:
                with self.lock:
                    self.next[lane] = max(self.next[lane], time.monotonic() + 5 + 5 * random.random())
                continue
            if r.status_code in (400, 403):
                return lane, r.status_code, None, 0.0, 0  # empty input or safety block: nothing billed
            if r.status_code != 200:
                raise RuntimeError(f"OpenRouter {last}")
            j = r.json()
            if "error" in j:
                time.sleep(min(60, 2**attempt) * (0.5 + random.random()))
                continue
            u = j.get("usage") or {}
            if j.get("model") != lane or j.get("provider") != "Google" or not isinstance(u.get("prompt_tokens"), int):
                raise RuntimeError(f"unexpected route/usage: {json.dumps(j)[:300]}")
            return lane, 200, u["prompt_tokens"], float(u.get("cost") or 0), int(j.get("created") or 0)
        raise RuntimeError(f"transient failures persisted; last {last}")

    def content(self, text: str) -> int | None:
        row = self.cached(text)
        if row is None:
            if self.spent() >= self.budget:
                raise RuntimeError(f"budget ${self.budget} reached")
            row = self._post(text)
            with self.lock:
                self.db.execute("INSERT OR IGNORE INTO probe VALUES(?,?,?,?,?,?)", (text, *row))
            row = row[1:3]
        status, prompt = row
        return prompt - FRAME if status == 200 else None

    def many(self, texts: list[str], workers: int = 32) -> list[int | None]:
        todo = [t for t in dict.fromkeys(texts) if self.cached(t) is None]
        if todo:
            with ThreadPoolExecutor(workers) as pool:
                list(pool.map(self.content, todo))
        return [self.content(t) for t in texts]


def load_additions() -> list[dict]:
    return json.loads(ADDITIONS.read_text()) if ADDITIONS.exists() else []


def model():
    """Model M plus additions.json and the fitted scores.json merge-order overrides."""
    scores = json.loads(SCORES.read_text()) if SCORES.exists() else {}
    return model_m.build(additions=[(a["surface"], a["score"]) for a in load_additions()], scores=scores)


HELD_OUT = {"holdout", "paired"}  # paired rows reuse the texts of the original Gemini 4 holdouts


def holdouts() -> dict[str, list[tuple[str, int]]]:
    """Clean evaluation sets, never used by discovery or fit: our Hydrogen holdout rows, the original
    Gemini 4 fixtures (prompt minus the 31-token frame, or content counts), and the peer's holdout.json."""
    fx = json.loads((NATIVES / "fixtures/gemini4-hydrogen.json").read_text())["rows"]
    bx = json.loads((NATIVES / "fixtures/gemini4-hydrogen-boundaries.json").read_text())["rows"]
    out = {"Hydrogen holdout": [(r["text"], r["prompt"] - FRAME) for r in fx + bx
                                if r.get("split") in HELD_OUT and r.get("prompt")]}
    original = []
    for name in ("gemini4-openrouter", "gemini4-calibration"):
        original += [(r["text"], r["prompt"] - FRAME) for r in json.loads((NATIVES / f"fixtures/{name}.json").read_text())["rows"]]
    tax = json.loads((NATIVES / "fixtures/gemini4-language-tax.json").read_text())["rows"]
    out["original Gemini 4 fixtures"] = list(dict(original).items()) + [(r["text"], r["tokens"]) for r in tax]
    peer = model_m.LAYERS / "holdout.json"
    if peer.exists():
        out["peer holdout.json"] = [(r["text"], r["tokens"]) for r in json.loads(peer.read_text()) if r["agree"]]
    return out


def billed() -> list[tuple[str, int]]:
    """Every billed (text, content tokens) pair outside the holdouts: Hydrogen fixtures, the peer's
    words.json and train-natural.json (rows whose raw and padded counts agree, i.e. no injection),
    campaign probes."""
    rows = []
    fx = json.loads((NATIVES / "fixtures/gemini4-hydrogen.json").read_text())["rows"]
    rows += [(r["text"], r["prompt"] - FRAME) for r in fx if "prompt" in r and r.get("split") not in HELD_OUT]
    bx = json.loads((NATIVES / "fixtures/gemini4-hydrogen-boundaries.json").read_text())["rows"]
    rows += [(r["text"], r["prompt"] - FRAME) for r in bx if r["status"] == 200 and r.get("split") not in HELD_OUT]
    words = model_m.LAYERS / "words.json"
    if words.exists():
        rows += [(t, n) for t, n in json.loads(words.read_text()).items() if n is not None]
    natural = model_m.LAYERS / "train-natural.json"
    if natural.exists():
        rows += [(r["text"], r["tokens"]) for r in json.loads(natural.read_text()) if r["agree"]]
    if DB.exists():
        db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
        rows += [(t, p - FRAME) for t, p in db.execute("SELECT text, prompt FROM probe WHERE status = 200")]
    # Under 1 is a failed measurement; over the UTF-8 byte length (byte fallback, the worst case) is a
    # hidden prompt Vertex injected in every context (e.g. 'レイプ' billed 417).
    return [(t, n) for t, n in rows if 1 <= n <= len(t.encode())]


def wiki() -> list[str]:
    """Unbilled Wikipedia intros fetched by `fetch-wiki` (candidate source only)."""
    return [json.loads(l)["text"] for l in WIKI.read_text().split("\n") if l] if WIKI.exists() else []


def fetch_wiki(args) -> None:
    """Append random Wikipedia intros in the peer's natural-text languages, skipping its train/holdout titles."""
    peer = [r for f in ("train-natural.json", "holdout.json") if (model_m.LAYERS / f).exists()
            for r in json.loads((model_m.LAYERS / f).read_text())]
    langs = sorted({r["source"].split(":")[1] for r in peer if r["source"].startswith("wikipedia:")})
    seen = {(r["source"].split(":")[1], r["title"]) for r in peer if r["source"].startswith("wikipedia:")}
    if WIKI.exists():
        seen |= {(r["lang"], r["title"]) for r in map(json.loads, filter(None, WIKI.read_text().split("\n")))}
    session = requests.Session()
    session.headers["User-Agent"] = "omp-tokenizer-research/1.0 (https://github.com/can1357/oh-my-pi)"

    def batch(lang):
        """Up to 20 random main-namespace intros (the extracts limit per request)."""
        r = session.get(f"https://{lang}.wikipedia.org/w/api.php", timeout=60, params={
            "action": "query", "format": "json", "generator": "random", "grnnamespace": 0, "grnlimit": 20,
            "prop": "extracts", "exintro": 1, "explaintext": 1, "exlimit": 20})
        r.raise_for_status()
        pages = (r.json().get("query") or {}).get("pages", {}).values()
        return [{"lang": lang, "title": p["title"], "text": (p.get("extract") or "").strip()} for p in pages]

    added = 0
    with ThreadPoolExecutor(2) as pool, WIKI.open("a") as f:
        for rows in pool.map(batch, [lang for lang in langs for _ in range(-(-args.per_lang // 20))]):
            for row in rows:
                if row["text"] and (row["lang"], row["title"]) not in seen:
                    seen.add((row["lang"], row["title"]))
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")
                    added += 1
    print(f"{len(langs)} languages; added {added} intros; {WIKI}")


def bill_wiki(args) -> None:
    """Measure every fetched intro once. Billed intros join billed(): the miscounted ones lead discovery's
    queue (they hold a missing piece), and all of them train the rank fit. Raw text, so an intro Vertex
    injects a hidden prompt into is noise; the byte bound in billed() removes only the largest."""
    oracle = Oracle(args.budget)
    sp = model()
    texts = wiki()
    got = oracle.many(texts)
    measured = [(t, n) for t, n in zip(texts, got) if n is not None]
    off = sum(1 for t, n in measured if model_m.count(sp, t) != n)
    print(f"billed {len(measured)}/{len(texts)} intros; model miscounts {off}; spent ${oracle.spent():.3f}")


def corpus() -> list[str]:
    """Public running text: UDHR translations minus header lines, and CPython's stdlib modules."""
    texts = []
    with zipfile.ZipFile(UDHR) as z:
        for name in sorted(z.namelist()):
            if name.endswith(".txt") and "udhr_" in name:
                lines = z.read(name).decode("utf-8", "replace").split("\n")[5:]
                texts.extend(l.strip() for l in lines if l.strip())
    stdlib = Path(sysconfig.get_paths()["stdlib"])
    for path in sorted(stdlib.glob("*.py")):
        texts.extend(block for block in path.read_text("utf-8", "replace").split("\n\n") if block.strip())
    return texts


def pairs(sp, texts: list[str]) -> Counter:
    """Adjacent token pairs of M (no byte-fallback halves) -> (left, right) occurrence counts."""
    out = Counter()
    for text in texts:
        for _, seg in hb.segments(hb.preprocess(text)):
            if seg is None:
                continue
            pieces = sp.encode(seg, out_type=str)
            for a, b in zip(pieces, pieces[1:]):
                if not (a.startswith("<0x") or b.startswith("<0x")):
                    out[(a, b)] += 1
    return out


def group(cands: list[str]) -> str:
    return PAD + PAD.join(cands) + PAD


def resolve(oracle: Oracle, sp, cands: list[str], measured, out: dict) -> None:
    """Billed cost of each candidate into `out`, probing `group(cands)` unless `measured` is given."""
    if measured is None:
        measured = oracle.content(group(cands))
        if measured is None:  # safety-blocked: no count, so no inference; split and probe both halves
            if len(cands) == 1:
                out[cands[0]] = None
                return
            half = len(cands) // 2
            resolve(oracle, sp, cands[:half], None, out)
            resolve(oracle, sp, cands[half:], None, out)
            return
    if measured == model_m.count(sp, group(cands)):
        for c in cands:
            out[c] = model_m.count(sp, c)
        return
    if len(cands) == 1:
        out[cands[0]] = measured - 2
        return
    half = len(cands) // 2
    left = oracle.content(group(cands[:half]))
    resolve(oracle, sp, cands[:half], left, out)
    right = None if left is None else measured - left + 1
    resolve(oracle, sp, cands[half:], right if right is not None and right >= 2 else None, out)


def discover(args) -> None:
    oracle = Oracle(args.budget)
    sp = model()
    miscounted = pairs(sp, [t for t, n in billed() if model_m.count(sp, t) != n])
    natural = pairs(sp, wiki())
    public = pairs(sp, corpus())
    tested = {r[0] for r in oracle.db.execute("SELECT surface FROM candidate")}
    todo, queued = [], set()
    for (a, b), _ in [*miscounted.most_common(), *natural.most_common(), *public.most_common()]:
        surface = (a + b).replace("\u2581", " ")
        if surface in tested or surface in queued or PAD in surface or model_m.count(sp, surface) < 2:
            continue
        todo.append((surface, a, b))
        queued.add(surface)
        if len(todo) == args.top:
            break
    found = miscounted + natural + public
    cost = sum(model_m.count(sp, group([s for s, _, _ in todo[k:k + GROUP]])) + FRAME for k in range(0, len(todo), GROUP))
    print(f"distinct pairs {len(found)}; untested candidates queued {len(todo)}; "
          f"groups {-(-len(todo) // GROUP)}; first-pass input ~${cost * 1.5e-6:.2f} before bisection")
    if args.dry_run or not todo:
        return
    rnd = 1 + (oracle.db.execute("SELECT COALESCE(MAX(round), 0) FROM candidate").fetchone()[0])
    parts = {s: (a, b) for s, a, b in todo}
    out: dict = {}
    groups = [[s for s, _, _ in todo[k:k + GROUP]] for k in range(0, len(todo), GROUP)]
    with ThreadPoolExecutor(32) as pool:
        list(pool.map(lambda g: resolve(oracle, sp, g, None, out), groups))
    cheaper = [s for s, c in out.items() if c is not None and c < model_m.count(sp, s)]
    alone = dict(zip(cheaper, oracle.many([group([s]) for s in cheaper])))
    with oracle.lock:
        for s, c in out.items():
            a, b = parts[s]
            v = alone.get(s)
            verified = None if s not in alone else int(v is not None and v - 2 == c)
            oracle.db.execute("INSERT OR REPLACE INTO candidate VALUES(?,?,?,?,?,?,?)",
                              (s, a, b, model_m.count(sp, s), c, verified, rnd))
    write_additions(oracle, sp)
    print(f"round {rnd}: resolved {len(out)}, cheaper {len(cheaper)}, verified "
          f"{sum(1 for s in cheaper if alone.get(s) is not None and alone[s] - 2 == out[s])}; spent ${oracle.spent():.3f}")


def write_additions(oracle: Oracle, sp) -> None:
    """additions.json = every verified single-token candidate, scored just below its later component."""
    adds = {a["surface"]: a for a in load_additions()}
    for surface, left, right in oracle.db.execute(
        "SELECT surface, left, right FROM candidate WHERE verified = 1 AND cost = 1"
    ):
        if surface not in adds:
            score = min(sp.GetScore(sp.PieceToId(left)), sp.GetScore(sp.PieceToId(right))) - 0.5
            adds[surface] = {"surface": surface, "score": score}
    ADDITIONS.write_text(json.dumps(sorted(adds.values(), key=lambda a: -a["score"]), ensure_ascii=False, indent=1))


LEVELS = (0, 1e3, 1e4, 5e4, 1.5e5, float("inf"))  # offsets below the earliest score; inf = merge last


def fit(_args) -> None:
    adds = load_additions()
    base = model_m.build()
    floor = min(base.GetScore(i) for i in range(base.GetPieceSize())) - 1
    earliest = {}
    for a in adds:
        pcs = base.encode(a["surface"], out_type=str)
        earliest[a["surface"]] = min(base.GetScore(base.PieceToId(p)) for p in pcs) - 0.5 if len(pcs) > 1 else a["score"]
    rows = billed()
    by_two = {}
    for a in adds:
        by_two.setdefault(a["surface"][:2], []).append(a["surface"])
    holds: dict[str, list[int]] = {a["surface"]: [] for a in adds}
    for k, (t, _) in enumerate(rows):
        seen = set()
        for i in range(len(t) - 1):
            for s in by_two.get(t[i:i + 2], ()):
                if s not in seen and t.startswith(s, i):
                    seen.add(s)
                    holds[s].append(k)
    affected = sorted({k for ks in holds.values() for k in ks})
    print(f"{len(adds)} additions; {len(affected)} of {len(rows)} billed texts contain one")

    def score_at(surface, level):
        return floor if level == float("inf") else earliest[surface] - level

    errs = []
    for level in LEVELS:
        sp = model_m.build(additions=[(s, score_at(s, level)) for s in holds])
        errs.append({k: abs(model_m.count(sp, rows[k][0]) - rows[k][1]) for k in affected})
    choice = {s: min(range(len(LEVELS)), key=lambda li: (sum(errs[li][k] for k in ks), li)) for s, ks in holds.items()}
    sp = model_m.build(additions=[(s, score_at(s, LEVELS[li])) for s, li in choice.items()])
    total = sum(abs(model_m.count(sp, rows[k][0]) - rows[k][1]) for k in affected)
    print(f"abs error on affected texts: earliest {sum(errs[0].values())}, fitted {total}; "
          f"levels {Counter(LEVELS[li] for li in choice.values()).most_common()}")
    for a in adds:
        a["score"] = score_at(a["surface"], LEVELS[choice[a["surface"]]])
    ADDITIONS.write_text(json.dumps(sorted(adds, key=lambda a: -a["score"]), ensure_ascii=False, indent=1))


def evaluate(_args) -> None:
    sp = model()
    print(f"model M + {len(load_additions())} additions")
    sources = {f"HOLDOUT {k}": v for k, v in holdouts().items()}
    fx = json.loads((NATIVES / "fixtures/gemini4-hydrogen.json").read_text())["rows"]
    sources["fixture"] = [(r["text"], r["prompt"] - FRAME) for r in fx if "prompt" in r and r.get("split") not in HELD_OUT]
    bx = json.loads((NATIVES / "fixtures/gemini4-hydrogen-boundaries.json").read_text())["rows"]
    sources["boundaries"] = [(r["text"], r["prompt"] - FRAME) for r in bx if r["status"] == 200 and r.get("split") not in HELD_OUT]
    if DB.exists():
        db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
        sources["campaign singles"] = [(t[1:-1], p - FRAME - 2) for t, p in db.execute(
            "SELECT text, prompt FROM probe WHERE status = 200 AND text LIKE char(1) || '%' || char(1)")
            if PAD not in t[1:-1]]
    words = model_m.LAYERS / "words.json"
    if words.exists():
        sources["peer words.json"] = [(t, n) for t, n in json.loads(words.read_text()).items() if n is not None]
    natural = model_m.LAYERS / "train-natural.json"
    if natural.exists():
        sources["train-natural.json"] = [(r["text"], r["tokens"]) for r in json.loads(natural.read_text()) if r["agree"]]
    for name, rows in sources.items():
        errors = [model_m.count(sp, t) - n for t, n in rows]
        total = sum(n for _, n in rows) or 1
        print(f"{name:34} exact {sum(e == 0 for e in errors)}/{len(errors)}  abs {sum(map(abs, errors))} "
              f"({100 * sum(map(abs, errors)) / total:.2f}% of {total} tokens)  signed {sum(errors):+d}")


def probe(args) -> None:
    oracle = Oracle(args.budget)
    sp = model()
    texts = json.load(sys.stdin)
    for t, h in zip(texts, oracle.many(texts)):
        m = model_m.count(sp, t)
        print(f"{h if h is not None else '-':>5} model {m:>5}  {'' if h is None else f'{m - h:+d}'}  {t[:70]!r}")
    print(f"spent ${oracle.spent():.4f}", file=sys.stderr)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("evaluate")
    sub.add_parser("fit")
    w = sub.add_parser("fetch-wiki")
    w.add_argument("--per-lang", type=int, default=200)
    b = sub.add_parser("bill-wiki")
    p = sub.add_parser("probe")
    d = sub.add_parser("discover")
    d.add_argument("--top", type=int, default=20000, help="most frequent untested candidates this round")
    d.add_argument("--dry-run", action="store_true")
    for s in (b, p, d):
        s.add_argument("--budget", type=float, default=25.0, help="stop once the campaign cache has cost this (USD)")
    args = ap.parse_args()
    {"evaluate": evaluate, "probe": probe, "discover": discover, "fit": fit, "fetch-wiki": fetch_wiki,
     "bill-wiki": bill_wiki}[args.cmd](args)
