"""Gemini 4 base model M: Gemma 3's SentencePiece BPE edited by measured membership layers.

    sp = build(additions=[(" word", score), ...])
    n = count(sp, text)            # content tokens, rules from tools/hydrogen/hydrogen_boundaries.py

Membership layers (tools/cache/gemini4-layers/, OpenRouter billed counts):
  deletions.json  {gemma3_id: isolated count}; != 1 means the piece is absent and is REMOVED from the
                  proto. Removal ("absent") beat SentencePiece's UNUSED-resegment semantics on 519 vs
                  131 of the 725 dictionary words where the two differ.
  chars.json      {codepoint: isolated cost}; 1 = single token (appended when new), >1 = byte fallback
                  (Gemma 3's single-char piece is removed).
Merge priority is the piece score, as in Gemma 3 (higher wins). Appended characters get the lowest
score: single characters are never merge products, so their score never decides a merge.
"""

import json
import sys
from pathlib import Path

import sentencepiece

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "hydrogen"))
import hydrogen_boundaries as hb  # noqa: E402

LAYERS = HERE.parent / "cache" / "gemini4-layers"
NORMAL = 1


def _layer(name):
    return {int(k): v for k, v in json.loads((LAYERS / name).read_text()).items()}


def build(additions=(), scores=None, deletions=None, chars=None):
    """SentencePiece processor for M plus `additions` [(surface, score)].

    `scores` {surface: score} overrides the merge priority of kept pieces (the rank fit).
    Surfaces use ' ' for spaces.
    """
    return sentencepiece.SentencePieceProcessor(model_proto=proto(additions, scores, deletions, chars).SerializeToString())


def export(path, additions=(), scores=None):
    """Write the native asset (`data/gemini4.bin.zst`): NORMAL pieces sorted by descending score,
    scores kept, so ID order is merge priority and ties stay ties (`utok::spm`)."""
    import zstandard

    src = proto(additions, scores)
    out = type(src)()
    out.CopyFrom(src)
    out.trainer_spec.model_prefix = "gemini4: MODIFIED Gemma 3 tokenizer by oh-my-pi; see gemini4-NOTICE.txt"
    del out.pieces[:]
    rest = [p for p in src.pieces if p.type != NORMAL]
    normal = sorted((p for p in src.pieces if p.type == NORMAL), key=lambda p: -p.score)
    out.pieces.extend(rest)
    out.pieces.extend(normal)
    Path(path).write_bytes(zstandard.ZstdCompressor(level=19).compress(out.SerializeToString()))


def proto(additions=(), scores=None, deletions=None, chars=None):
    """The edited Gemma 3 `ModelProto` behind `build`."""
    scores = {s.replace(" ", "▁"): v for s, v in (scores or {}).items()}
    deletions = _layer("deletions.json") if deletions is None else deletions
    chars = _layer("chars.json") if chars is None else chars
    absent = {i for i, v in deletions.items() if v is not None and v != 1}
    byte_only = {chr(cp) for cp, v in chars.items() if v is not None and v > 1}
    single = {chr(cp) for cp, v in chars.items() if v == 1}
    src = hb._proto()
    proto = type(src)()
    proto.CopyFrom(src)
    del proto.pieces[:]
    have = set()
    for i, p in enumerate(src.pieces):
        if i in absent or (p.type == NORMAL and (p.piece in byte_only or hb._mixed_upper(p.piece))):
            continue
        if p.type == 4 and hb.SPECIAL_TEXT.fullmatch(p.piece):
            continue  # control spellings are ordinary text in Gemini 4
        proto.pieces.append(p)
        if p.piece in scores:
            proto.pieces[-1].score = scores[p.piece]
        have.add(p.piece)
    floor = min(p.score for p in proto.pieces if p.type == NORMAL) - 1
    for ch in sorted(single - {c.replace("▁", " ") for c in have}):
        piece = ch.replace(" ", "▁")
        if piece not in have:
            proto.pieces.add(piece=piece, score=floor, type=NORMAL)
            have.add(piece)
    for surface, score in additions:
        piece = surface.replace(" ", "▁")
        if piece not in have:
            proto.pieces.add(piece=piece, score=score, type=NORMAL)
            have.add(piece)
    return proto


def count(sp, text):
    """Billed content tokens of `text` (frame excluded) under the measured boundary rules."""
    return hb.count_with(sp, hb.preprocess(text))
