"""Hydrogen preprocessing and pre-split boundaries, measured against the provider.

measure(text)    one paid request (raw usage.prompt_tokens); every response is appended to
                 tools/cache/hydrogen/boundaries.jsonl before it is returned.
preprocess(text) the measured normalization/edge rules, applied before a Gemma3-style BPE.
gemma3(text)     Gemma 3 SentencePiece content count (reference only).

Offline: python3 hydrogen_boundaries.py --verify [FIXTURE]
"""

import argparse
import json
import os
import re
import threading
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

NATIVES = Path(__file__).resolve().parents[2]
FIXTURE = NATIVES / 'fixtures' / 'gemini4-hydrogen-boundaries.json'
CACHE = NATIVES / 'tools' / 'cache' / 'hydrogen' / 'boundaries.jsonl'
GEMMA3 = NATIVES / 'data' / 'gemma3.bin.zst'
MODEL = 'google/gemini-4-hydrogen'
PROVIDER = 'Google'
ENDPOINT = 'google-vertex/global'
FRAME = 31  # prompt_tokens("a") == 32 and "a" is one content token
REQUEST_CAP = 250
URL = 'https://openrouter.ai/api/v1/chat/completions'

_lock = threading.Lock()


def _body(text):
    return {'model': MODEL, 'messages': [{'role': 'user', 'content': text}], 'max_tokens': 1,
            'provider': {'only': [ENDPOINT], 'allow_fallbacks': False}}


def _append(record):
    with _lock:
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        with CACHE.open('a', encoding='utf-8') as f:
            f.write(json.dumps(record, ensure_ascii=False) + '\n')
            f.flush()
            os.fsync(f.fileno())


def measure(text: str) -> dict:
    """One Hydrogen request. 200 -> prompt/model/provider/created; 400 -> status/error. Raises otherwise."""
    import requests

    r = requests.post(URL, json=_body(text), timeout=(10, 120), allow_redirects=False,
                      headers={'Authorization': f'Bearer {os.environ["OPENROUTER_API_KEY"]}'})
    try:
        raw = r.json()
    except ValueError:
        raw = {'_text': r.text[:2000]}
    _append({'text': text, 'status': r.status_code, 'response': raw})
    if r.status_code == 400:
        return {'status': 400, 'error': raw.get('error')}
    if r.status_code != 200 or 'error' in raw:
        raise RuntimeError(f'HTTP {r.status_code}: {json.dumps(raw)[:300]}')
    usage = raw.get('usage') or {}
    if raw.get('model') != MODEL or raw.get('provider') != PROVIDER or type(usage.get('prompt_tokens')) is not int:
        raise RuntimeError(f'route/usage mismatch: {json.dumps(raw)[:300]}')
    return {'status': 200, 'prompt': usage['prompt_tokens'], 'model': raw['model'], 'provider': raw['provider'],
            'created': raw.get('created'), 'cost': (usage.get('cost') or 0)}


def _lines():
    # split on '\n' only: str.splitlines() also breaks on U+2028, U+0085, U+001C-1F inside JSON strings
    return [l for l in CACHE.read_text(encoding='utf-8').split('\n') if l]


def cached() -> dict:
    """text -> parsed result for every Hydrogen response recorded so far (last record wins)."""
    out = {}
    if not CACHE.exists():
        return out
    for line in _lines():
        rec = json.loads(line)
        raw = rec['response']
        if rec['status'] == 200 and 'error' not in raw:
            u = raw['usage']
            out[rec['text']] = {'status': 200, 'prompt': u['prompt_tokens'], 'model': raw['model'],
                                'provider': raw['provider'], 'created': raw.get('created'), 'cost': u.get('cost') or 0}
        else:
            out[rec['text']] = {'status': rec['status'], 'error': raw.get('error')}
    return out


def requests_spent() -> int:
    return len(_lines()) if CACHE.exists() else 0


def _measure_recorded(text):
    """measure(), but a non-200/400 response (already cached raw, e.g. 403 safety) is not fatal."""
    try:
        return measure(text)
    except RuntimeError as e:
        return {'error': str(e)}


def probe(texts, workers=4) -> dict:
    """Measure texts not yet in the cache (concurrency <= 4, hard cap REQUEST_CAP); return text -> result."""
    have = cached()
    todo = [t for t in dict.fromkeys(texts) if t not in have]
    if requests_spent() + len(todo) > REQUEST_CAP:
        raise RuntimeError(f'request cap: {requests_spent()} spent + {len(todo)} new > {REQUEST_CAP}')
    if todo:
        with ThreadPoolExecutor(min(workers, 4)) as pool:
            list(pool.map(_measure_recorded, todo))
        have = cached()
    return {t: have[t] for t in texts}


# --- measured rules -------------------------------------------------------------------------
# Trailing whitespace is removed by the API before tokenization, using exactly ECMAScript's
# String.prototype.trimEnd set (WhiteSpace + LineTerminator): U+FEFF and U+2028 are trimmed,
# U+0085, U+001F, U+180E, U+200B and U+2060 are not. Leading whitespace is never trimmed.
TRIM = ('\t\n\x0b\x0c\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008'
        '\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
# The chat template ends the user header with LF; a leading LF run in the content joins that LF's
# run (runs cap at 31), so dropping up to 30 leading LFs reproduces the content cost exactly.
TEMPLATE_LF = 30
RUN = 31  # max repeats per whitespace-run piece: space, tab, LF, and (new in Hydrogen) CRLF
MARKER = '\u2581'  # a literal U+2581 is not a space: it costs its 3 UTF-8 bytes
# Gemma3 user-defined spellings that Hydrogen tokenizes as ordinary text (HTML tags stay atomic).
SPECIAL_TEXT = re.compile(r'<mask>|\[multimodal\]|<(?:start|end)_of_(?:turn|image)>|<unused\d+>')


def preprocess(text: str, *, trim='js', lead='template') -> str:
    """Text-level rules applied before the BPE: trailing trim, then the template-LF join.

    trim/lead select competing hypotheses for witnesses: trim in js|python|none|both, lead in
    template|none|all. The defaults are the measured rules.
    """
    if trim == 'js':
        text = text.rstrip(TRIM)
    elif trim == 'python':
        text = text.rstrip()
    elif trim == 'both':
        text = text.strip(TRIM)
    if lead == 'template':
        n = len(text) - len(text.lstrip('\n'))
        text = text[min(n, TEMPLATE_LF):]
    elif lead == 'all':
        text = text.lstrip('\n')
    return text


def _mixed_upper(piece: str) -> bool:
    """Upper, Upper, lower inside one piece: absent from Hydrogen (JUnit=2, IOException=2, OAuthToken=3)."""
    cat = [unicodedata.category(ch) for ch in piece]
    return any(a == 'Lu' and b == 'Lu' and c == 'Ll' for a, b, c in zip(cat, cat[1:], cat[2:]))


def case_split(text: str) -> list:
    """Pre-split between a lowercase and an uppercase letter (YouTube=2, getElementById=4, McKinsey=2)."""
    out, start = [], 0
    for i in range(1, len(text)):
        if unicodedata.category(text[i - 1]) == 'Ll' and unicodedata.category(text[i]) == 'Lu':
            out.append(text[start:i])
            start = i
    out.append(text[start:])
    return out


@lru_cache(maxsize=1)
def _proto():
    import zstandard
    from sentencepiece import sentencepiece_model_pb2 as pb

    proto = pb.ModelProto()
    proto.ParseFromString(zstandard.ZstdDecompressor().decompress(GEMMA3.read_bytes(), max_output_size=1 << 28))
    return proto


@lru_cache(maxsize=4)
def _sp(case=False, specials=False):
    """Gemma3 SentencePiece; case/specials mark Hydrogen-absent pieces UNUSED (type 5)."""
    import sentencepiece

    proto = _proto()
    if case or specials:
        proto = type(proto)()
        proto.CopyFrom(_proto())
        for p in proto.pieces:  # type 4 user-defined, 1 normal
            if (specials and p.type == 4 and SPECIAL_TEXT.fullmatch(p.piece)) or (case and p.type == 1 and _mixed_upper(p.piece)):
                p.type = 5
    return sentencepiece.SentencePieceProcessor(model_proto=proto.SerializeToString())


def gemma3(text: str) -> int:
    """Raw Gemma 3 SentencePiece count."""
    return len(_sp().encode(text))


def segments(text: str, *, crlf='runs', marker='bytes', case='split'):
    """Split preprocessed `text` under the measured segmentation rules, yielding (tokens, None)
    for a literal U+2581 (its 3 bytes) or a CRLF run (up to RUN pairs per token), and (None, seg)
    for each SentencePiece input; no segment crosses a lowercase->uppercase boundary.
    Keyword arguments select competing hypotheses.
    """
    parts = [MARKER if marker == 'bytes' else '', r'(?:\r\n)+' if crlf == 'runs' else '']
    pattern = '|'.join(x for x in parts if x)
    for seg in re.split(f'({pattern})', text) if pattern else [text]:
        if not seg:
            continue
        if marker == 'bytes' and seg == MARKER:
            yield 3, None
        elif crlf == 'runs' and seg.startswith('\r\n'):
            yield -(-len(seg) // (2 * RUN)), None
        else:
            for x in case_split(seg) if case == 'split' else [seg]:
                yield None, x


def count_with(sp, text: str, **rules) -> int:
    """Count preprocessed `text` with SentencePiece `sp` over segments(text, **rules)."""
    return sum(n if seg is None else len(sp.encode(seg)) for n, seg in segments(text, **rules))


def estimate(text: str, *, norm=None, crlf='runs', marker='bytes', case='split', specials='text', **pre) -> int:
    """preprocess + the measured boundary rules over Gemma3's vocabulary.

    Hydrogen's piece deletions/additions are not modelled here (that is the vocabulary recovery).
    Keyword arguments select competing hypotheses; the defaults are the measured rules.
    """
    if norm:
        text = unicodedata.normalize(norm, text)
    if crlf == 'lf':
        text = text.replace('\r\n', '\n')
    return count_with(_sp(case == 'split', specials == 'text'), preprocess(text, **pre), crlf=crlf, marker=marker, case=case)


def content(row) -> int:
    return row['prompt'] - FRAME


def score(rows, count):
    err = [count(r['text']) - content(r) for r in rows]
    return {'n': len(err), 'exact': sum(e == 0 for e in err), 'absError': sum(map(abs, err)), 'signedError': sum(err)}


def verify(path=FIXTURE):
    """Replay the fixture offline: rule witnesses and holdout scores. Exits non-zero on any drift."""
    fx = json.loads(Path(path).read_text(encoding='utf-8'))
    rows = {r['name']: r for r in fx['rows']}
    bad = []
    for r in fx['rows']:
        if r['status'] == 200 and r.get('model', MODEL) != MODEL:
            bad.append(f'{r["name"]}: model {r["model"]}')
    for rule in fx['rules']:
        for w in rule['witnesses']:
            r = rows[w['row']]
            got = content(r) if r['status'] == 200 else f'HTTP {r["status"]}'
            if got != w['measured']:
                bad.append(f'{rule["id"]}/{w["row"]}: measured {got} != {w["measured"]}')
                continue
            if 'rule' in w:
                pred = estimate(r['text'], **w['rule']['variant'])
                if pred != w['rule']['predicts'] or (rule['status'] == 'verified' and pred != got):
                    bad.append(f'{rule["id"]}/{w["row"]}: rule predicts {pred}, stored {w["rule"]["predicts"]}, measured {got}')
            for comp in w.get('competitors', []):
                pred = estimate(r['text'], **comp['variant']) if 'variant' in comp else comp['predicts']
                if pred != comp['predicts'] or (rule['status'] == 'verified' and pred == got):
                    bad.append(f'{rule["id"]}/{w["row"]}: competitor {comp["name"]} predicts {pred}, stored {comp["predicts"]}, measured {got}')
    hold = [r for r in fx['rows'] if r['split'] == 'holdout' and r['status'] == 200]
    for name, count in (('rawGemma3', gemma3), ('preprocessGemma3', lambda t: gemma3(preprocess(t))), ('estimate', estimate)):
        got = score(hold, count)
        if got != fx['holdout'][name]:
            bad.append(f'holdout {name}: {got} != {fx["holdout"][name]}')
    for line in bad:
        print('FAIL', line)
    n = sum(len(rule['witnesses']) for rule in fx['rules'])
    print(f'{len(fx["rows"])} rows, {len(fx["rules"])} rules, {n} witnesses, holdout {len(hold)}: '
          + ('ok' if not bad else f'{len(bad)} failures'))
    if bad:
        raise SystemExit(1)


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--verify', nargs='?', const=FIXTURE, type=Path, metavar='FIXTURE')
    args = ap.parse_args()
    if args.verify is None:
        ap.error('nothing to do; pass --verify')
    verify(args.verify)
