"""Fit Hydrogen's merge order for pieces it shares with model M.

    python3 merge_order.py parity        # the Python BPE must equal model_m on every billed text
    python3 merge_order.py fit [--min-gain N]   # write cache/hydrogen/scores.json overrides

Some words bill higher than M although every piece on M's path is a single token in Hydrogen (' aluetta'
3: ' alu' and 'etta' each cost 1). Hydrogen merged those pieces in a different order than Gemma 3's
scores, so the fit moves scores of existing pieces. Trying a move with SentencePiece means a 0.6 s
rebuild, so `Bpe` re-implements SentencePiece's BPE encoding over a mutable score table:

- user-defined pieces are atomic, matched longest-first at each position before merging;
- of all adjacent symbol pairs whose concatenation is a normal piece, the highest score merges first,
  the leftmost on ties;
- a final symbol that is not a piece costs its UTF-8 bytes (byte fallback).

`parity` proves the mirror before any fit result is trusted.

`fit`: for each miscounted short billed text, try moving each piece it contains to just above or just
below each other piece it contains; a move that makes the text count right is a candidate. Candidates
fixing at least `--min-gain` such texts are scored over every billed text containing the piece, most
fixes first, and accepted when the net error reduction against the current state is at least
`--min-gain`, so one noisy measurement cannot buy a reorder. A move is scored on short texts first
(words, single probes: microseconds each); only one that passes there is checked against the long texts
(paragraphs, group probes) before acceptance. Pieces in more than `--max-texts` billed texts are not moved.
Existing scores.json overrides are re-validated first: one whose removal does not cost at least
`--min-gain` is dropped, since the additions it was fitted against may have changed. scores.json is
saved every 50 accepted moves and when `--minutes` runs out. The holdout is reported before and after.
"""

import argparse
import heapq
import json
import sys
import time
from collections import Counter, defaultdict

from additions import SCORES, billed, holdouts, load_additions, model, model_m, hb  # noqa: F401  (hb re-exported)
from sentencepiece import sentencepiece_model_pb2

MAX_PIECE = 16  # longest substring considered a candidate piece
SHORT = 64  # texts up to this many characters are scored in the first phase

NORMAL, USER_DEFINED = 1, 4


class Bpe:
    def __init__(self, sp):
        proto = sentencepiece_model_pb2.ModelProto.FromString(sp.serialized_model_proto())
        self.score: dict[str, float] = {}
        self.atomic: dict[str, set[int]] = {}  # first char -> lengths of user-defined pieces
        for p in proto.pieces:
            if p.type == NORMAL:
                self.score[p.piece] = p.score
            elif p.type == USER_DEFINED:
                self.atomic.setdefault(p.piece[0], set()).add(len(p.piece))
        self.lengths = {c: sorted(v, reverse=True) for c, v in self.atomic.items()}
        self.user = {p.piece for p in proto.pieces if p.type == USER_DEFINED}

    def symbols(self, text: str) -> list[str]:
        out, i = [], 0
        while i < len(text):
            for n in self.lengths.get(text[i], ()):
                if text[i:i + n] in self.user:
                    out.append(text[i:i + n])
                    i += n
                    break
            else:
                out.append(text[i])
                i += 1
        return out

    def pieces(self, seg: str) -> list[str]:
        """SentencePiece BPE pieces of one segment (byte-fallback symbols left as their text)."""
        sym = self.symbols(seg.replace(" ", "\u2581"))
        n = len(sym)
        if n < 2:
            return sym
        nxt = list(range(1, n + 1))
        prv = list(range(-1, n - 1))
        alive = [True] * n
        heap = []
        score = self.score

        def offer(i):
            if i < 0 or nxt[i] >= n or sym[i] in self.user or sym[nxt[i]] in self.user:
                return
            s = score.get(sym[i] + sym[nxt[i]])
            if s is not None:
                heapq.heappush(heap, (-s, i, sym[i] + sym[nxt[i]]))

        for i in range(n - 1):
            offer(i)
        while heap:
            _, i, merged = heapq.heappop(heap)
            if not alive[i] or nxt[i] >= n or sym[i] + sym[nxt[i]] != merged:
                continue
            j = nxt[i]
            sym[i] = merged
            alive[j] = False
            nxt[i] = nxt[j]
            if nxt[j] < n:
                prv[nxt[j]] = i
            offer(prv[i])
            offer(i)
        return [sym[i] for i in range(n) if alive[i]]

    def count(self, text: str) -> int:
        total = 0
        for n, seg in hb.segments(hb.preprocess(text)):
            if seg is None:
                total += n
                continue
            for p in self.pieces(seg):
                total += 1 if (p in self.score or p in self.user) else len(p.encode())
        return total


def substrings(bpe: Bpe, text: str) -> set[str]:
    """Normal pieces (length >= 2) occurring in `text`'s SentencePiece segments."""
    out = set()
    for _, seg in hb.segments(hb.preprocess(text)):
        if seg is None:
            continue
        s = seg.replace(" ", "\u2581")
        for i in range(len(s)):
            for j in range(i + 2, min(len(s), i + MAX_PIECE) + 1):
                if s[i:j] in bpe.score:
                    out.add(s[i:j])
    return out


def fit(args) -> None:
    sp = model()
    bpe = Bpe(sp)
    overrides = json.loads(SCORES.read_text()) if SCORES.exists() else {}
    base = Bpe(model_m.build(additions=[(a["surface"], a["score"]) for a in load_additions()]))
    rows = billed()
    err = [bpe.count(t) - n for t, n in rows]
    has = [substrings(bpe, t) for t, _ in rows]
    index = defaultdict(list)
    for k, ps in enumerate(has):
        for p in ps:
            index[p].append(k)
    hold = [row for rows_ in holdouts().values() for row in rows_]
    hold_abs = lambda: sum(abs(bpe.count(t) - n) for t, n in hold)
    print(f"billed {len(rows)}: exact {err.count(0)}, abs {sum(map(abs, err))}; holdout abs {hold_abs()}")

    short = {q: [k for k in ks if len(rows[k][0]) <= SHORT] for q, ks in index.items()}
    long_ = {q: [k for k in ks if len(rows[k][0]) > SHORT] for q, ks in index.items()}

    def gain(q, v, which=None):
        old = bpe.score[q]
        bpe.score[q] = v
        new = {k: bpe.count(rows[k][0]) - rows[k][1] for k in (which if which is not None else index[q])}
        bpe.score[q] = old
        return sum(abs(e) - abs(err[k]) for k, e in new.items()), new

    def save():
        SCORES.write_text(json.dumps(overrides, ensure_ascii=False, indent=1))

    for surface in list(overrides):
        q = surface.replace(" ", "\u2581")
        if q not in base.score:  # the piece left the vocabulary
            del overrides[surface]
            continue
        g, new = gain(q, base.score[q])  # revert to the unfitted score
        if g < args.min_gain:
            bpe.score[q] = base.score[q]
            del overrides[surface]
            for k, e in new.items():
                err[k] = e
    print(f"kept {len(overrides)} existing overrides")

    targets = [k for k, e in enumerate(err) if 0 < abs(e) <= args.max_err and len(rows[k][0]) <= 64]
    candidates = Counter()
    for k in targets:
        t, n = rows[k]
        levels = sorted({bpe.score[r] for r in has[k]})
        for q in has[k]:
            old = bpe.score[q]
            for v in {x + d for x in levels for d in (0.25, -0.25)} - {old}:
                bpe.score[q] = v
                if bpe.count(t) == n:
                    candidates[(q, v)] += 1
            bpe.score[q] = old
    plausible = [(q, v) for (q, v), fixed in candidates.most_common()
                 if fixed >= args.min_gain and len(index[q]) <= args.max_texts]
    print(f"{len(targets)} miscounted short texts -> {len(candidates)} candidate moves, "
          f"{len(plausible)} fixing >= {args.min_gain}")

    accepted = 0
    deadline = time.monotonic() + 60 * args.minutes
    for q, v in plausible:
        if time.monotonic() > deadline:
            print("time budget reached")
            break
        g_short, new = gain(q, v, short[q])
        if g_short > -args.min_gain:
            continue
        g_long, new_long = gain(q, v, long_[q])
        if g_short + g_long > -args.min_gain:
            continue
        bpe.score[q] = v
        overrides[q.replace("\u2581", " ")] = v
        accepted += 1
        for k, e in (new | new_long).items():
            err[k] = e
        if accepted % 50 == 0:
            save()
    save()
    print(f"accepted {accepted} moves ({len(overrides)} overrides total); billed exact {err.count(0)}, "
          f"abs {sum(map(abs, err))}; holdout abs {hold_abs()}")


def parity(_args) -> None:
    sp = model()
    bpe = Bpe(sp)
    rows = billed() + [row for rows_ in holdouts().values() for row in rows_]
    bad = [(t, model_m.count(sp, t), bpe.count(t)) for t, _ in rows if model_m.count(sp, t) != bpe.count(t)]
    print(f"parity {len(rows) - len(bad)}/{len(rows)}")
    for t, a, b in bad[:15]:
        print(f"  model_m {a} python {b}  {t[:70]!r}")
    if bad:
        sys.exit(1)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("parity")
    f = sub.add_parser("fit")
    f.add_argument("--min-gain", type=int, default=2, help="net texts a move must fix")
    f.add_argument("--max-err", type=int, default=3, help="only search texts off by at most this much")
    f.add_argument("--max-texts", type=int, default=3000, help="do not move pieces found in more texts")
    f.add_argument("--minutes", type=float, default=45, help="stop accepting moves after this long")
    args = ap.parse_args()
    {"parity": parity, "fit": fit}[args.cmd](args)
