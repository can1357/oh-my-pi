# Generate fixtures/{qwen2,minimax,llama4,gemma4}.json from the reference HF tokenizers runtime
# (add_special_tokens=False) over the pinned tokenizer.json sources that
# tools/pack-hf.ts and tools/pack-gemma4.ts pack. Run those first: they fetch the sources.
#
# Usage: uv run --with tokenizers tools/gen-hf-fixtures.py [family...]

import json
import random
import sys
from pathlib import Path

import tokenizers
from tokenizers import Tokenizer

ROOT = Path(__file__).resolve().parent.parent
SOURCES = {
    "qwen2": "Qwen--Qwen2.5-7B-Instruct",
    "minimax": "MiniMaxAI--MiniMax-M1-80k",
    "llama4": "meta-models--Muse-Glimmer-30B",
    "gemma4": "google--gemma-4-E4B-it",
}


def byte_decoder():
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(0xA1, 0xAD)) + list(range(0xAE, 0x100))
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return {chr(c): b for c, b in zip(cs, bs)}


INV = byte_decoder()

corpus = json.loads((ROOT / "fixtures/corpus.json").read_text())

edge_cases = [
    # long single pieces (merge loop, incl. the >128-byte heap path)
    "z" + "a" * 4095,
    " " * 4097,
    "=" * 3000,
    # contraction casing and suffix attachment
    "It'S ODD THAT'S y'ALL'VE dOn'T CAN'T won'T",
    "'s 't 're 've 'm 'll 'd 'S 'T 'RE 'VE 'M 'LL 'D",
    # digit grouping \p{N}{1,3}
    "1 12 123 1234 12345 123456 1234567890123456789",
    "٠١٢٣٤٥٦٧٨٩ ०१२३४५६७८९",
    # punctuation swallows trailing slashes: [\r\n/]*
    "http:// a//b ///// -/\n\r\n//",
    "path/to/file.txt // comment /* block */",
    # whitespace boundary: \s+(?!\S) vs \s+
    "x   y",
    "x \t y  ",
    " \t\u000b\u000c\u00a0\u2028\u2029\u3000tail",
    "end   ",
    "\r\r\r\n\n \n\t\r\n x",
    # leading-symbol letter runs, case transitions, titlecase and marks
    "@word #tag $var %pct &amp *star _under __dunder__ mixed_Case_Words",
    "CamelCaseIdentifier SCREAMING_SNAKE kebab-case XMLHttpRequest iOS",
    "ǅungla Ǆ ǅ ǆ İstanbul ﬀ ﬁ ß ẞ",
    # NFC: Qwen 2 and MiniMax compose these, Llama 4 does not normalize
    "e\u0301le\u0300ve a\u0308\u0301 x\u0e48\u0e49 cafe\u0301 caf\u00e9",
    "\u212b \u2126 A\u030a \u1100\u1161\u11a8 \u0958",
    # scripts, emoji, ZWJ sequences, variation selectors, astral Han
    "中文English混排テスト한글1234",
    "👍🏽👨‍👩‍👧‍👦🇹🇷\ufe0f\u200d 𝕏 𠀀𠀁",
    "".join(chr(i) for i in range(1, 256)),
    "a",
    " ",
    "\t",
    "'",
    "\u00e9",
]

# The texts whose hosted prompt-token deltas were measured against these
# tokenizers (crates/natives/data/README.md).
provider_probes = [
    "hello world",
    "The quick brown fox jumps over the lazy dog. It's 12345 o'clock!",
    "def foo(x):\n    return x * 2  # double\n\n\nprint(foo(21))",
    "path/to/file.txt // comment /* block */ http:// a//b",
    "人工智能正在改变世界，深度学习模型的参数规模不断增长。",
    "日本語のテキストとカタカナ、ひらがな。",
    "한국어 문장입니다. 토크나이저 테스트.",
    "Привет, мир! Это проверка токенизатора.",
    "مرحبا بالعالم، هذا اختبار.",
    "नमस्ते दुनिया, यह एक परीक्षण है।",
    "👍🏽👨‍👩‍👧‍👦🇹🇷 emoji ✨",
    "e\u0301le\u0300ve caf\u00e9 cafe\u0301",
    "x   y \t z    \n\n\n   end",
    "CamelCaseIdentifier SCREAMING_SNAKE kebab-case 3.14159 1e-9",
    '{"key": [1, 2, 3], "nested": {"a": null}}',
    "ǅungla Ǆ İstanbul ﬀ ﬁ ß ẞ",
    "สวัสดีครับ ภาษาไทย",
]

rng = random.Random(0x6D756E65)
pools = [
    (0x20, 0x7F),
    (0xA0, 0x250),
    (0x300, 0x370),
    (0x400, 0x530),
    (0x600, 0x700),
    (0x900, 0x980),
    (0xE00, 0xE80),
    (0x3040, 0x3100),
    (0x4E00, 0x9FFF),
    (0xAC00, 0xD7A4),
    (0x1F300, 0x1F700),
    (0x20000, 0x20100),
]
random_texts = []
for _ in range(150):
    lo, hi = rng.choice(pools)
    random_texts.append(
        "".join(
            chr(rng.randrange(lo, hi)) if rng.random() < 0.8 else rng.choice(" \n\t\r.,'/0123")
            for _ in range(rng.randint(1, 60))
        )
    )


def vocab_texts(vocab, byte_level):
    """Every 997th vocab entry that is valid UTF-8, as is and extended out of vocab."""
    texts = []
    for key, _ in sorted(vocab.items(), key=lambda kv: kv[1])[::997]:
        try:
            text = bytes(INV[c] for c in key).decode("utf-8") if byte_level else key
        except UnicodeDecodeError:
            continue
        texts += [text, text + "龘", "x" + text]
    return texts


for name, source in SOURCES.items():
    if sys.argv[1:] and name not in sys.argv[1:]:
        continue
    path = ROOT / f"tools/cache/{source}.tokenizer.json"
    tok = Tokenizer.from_file(str(path))
    tj = json.loads(path.read_text())
    texts = corpus + edge_cases + provider_probes + random_texts + vocab_texts(tj["model"]["vocab"], not tj["model"]["byte_fallback"])
    seen = set()
    cases = []
    for text in texts:
        if text in seen:
            continue
        seen.add(text)
        ids = tok.encode(text, add_special_tokens=False).ids
        cases.append({"text": text, "ids": ids, "count": len(ids)})
    out = {
        "generator": f"uv run --with tokenizers tools/gen-hf-fixtures.py (tokenizers {tokenizers.__version__}, {source}, add_special_tokens=False)",
        "cases": cases,
    }
    (ROOT / f"fixtures/{name}.json").write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n")
    print(f"{name}: {len(cases)} cases")
