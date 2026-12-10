# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow"]
# ///
"""Tool-output legibility bench over PRODUCTION-rendered frames.

Corpus: toolflow.ts (real hashline `read`/`grep` results from this repo,
serialized by the shipping `serializeConversation`, dimmed `<out>` bodies).
Questions: line number of a unique token, verbatim line content, and file path
of a unique token. Every request carries all frames plus one batch of
questions; `--text` sends the serialized flow as text instead (ceiling).

  uv run bench_tool.py --model google/gemini-4-neon --shape 8on22-bw --size 2048
  uv run bench_tool.py --model google/gemini-4-neon --text
"""

import argparse
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import squad  # noqa: E402
from final import MODELS, cached  # noqa: E402
from providers import llm_complete, load_env_key  # noqa: E402
from run import CACHE, QA_CACHE, RESULTS, load_prompt, sha8  # noqa: E402

DIM = str.maketrans("", "", "\x0e\x0f")


def strict(pred: str, gold: str) -> float:
    """Whitespace-insensitive exact match that, unlike SQuAD EM, keeps punctuation."""
    p = " ".join(pred.strip().strip("`\"'").split())
    return float(p == " ".join(gold.split()))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="google/gemini-4-neon")
    ap.add_argument("--shape", help="production variant name (SHAPE_VARIANTS)")
    ap.add_argument("--size", type=int, help="frame edge override, px")
    ap.add_argument("--text", action="store_true", help="send the flow as text")
    ap.add_argument("--seed", type=int, default=1, help="corpus seed")
    ap.add_argument("--windows", type=int, default=40)
    ap.add_argument("--qpb", type=int, default=10)
    ap.add_argument("--workers", type=int, default=5)
    ap.add_argument("--max-tokens", type=int, default=32768)
    ap.add_argument("--effort", default=None)
    ap.add_argument("--fresh", action="store_true")
    ap.add_argument("--cache-only", action="store_true", help="score cached batches only; send nothing")
    args = ap.parse_args()
    if not args.text and not args.shape:
        ap.error("pass --shape or --text")
    price_in, price_out = MODELS[args.model]
    keys = {"openrouter": load_env_key("OPENROUTER_API_KEY"), "anthropic": "", "openai": ""}

    corpus = CACHE / f"toolflow-s{args.seed}-w{args.windows}"
    if not (corpus / "questions.json").exists():
        subprocess.run(
            ["bun", str(HERE / "toolflow.ts"), str(args.seed), str(args.windows), str(corpus)],
            check=True,
        )
    flow = (corpus / "flow.txt").read_text()
    questions = json.loads((corpus / "questions.json").read_text())

    if args.text:
        label, n_frames = "text", 0
        ctx_blocks = [{"text": load_prompt("tool-qa-text.md").replace("{flow}", flow.translate(DIM))}]
    else:
        shape = json.loads(
            subprocess.check_output(
                ["bun", str(HERE / "render_pages.ts"), "--resolve-shape", args.model, args.shape],
                text=True,
            )
        )
        if args.size:
            shape["frameSize"] = args.size
        size = shape["frameSize"]
        label = f"{args.shape}-{size}"
        frame_dir = CACHE / f"prod-tool-frames-{label}-{sha8(flow, json.dumps(shape, sort_keys=True))}"
        if not frame_dir.exists() or not any(frame_dir.iterdir()):
            flow_file = corpus / "flow.txt"
            subprocess.run(
                ["bun", str(HERE / "render_pages.ts"), str(flow_file), json.dumps(shape), str(frame_dir)],
                check=True,
            )
        pngs = sorted(frame_dir.glob("page-*.png"))
        n_frames = len(pngs)
        cols = size // shape["cellWidth"]
        rows = size // shape["cellHeight"] // shape.get("lineRepeat", 1)
        if shape.get("columns") == 2:
            layout = (
                f"Frame: two side-by-side columns, each {(cols - 3) // 2} characters wide, up to {rows} rows tall; "
                "read left top->bottom, then right."
            )
        else:
            layout = (
                f"Frame: one grid {cols} characters wide, up to {rows} rows tall; read left->right, top->bottom. "
                "No word wrap; words may break across rows."
            )
        ink = ""
        if shape.get("stopwordDim"):
            ink += " Function words: dim gray; content words: full ink."
        if shape.get("variant") == "sent":
            ink += " Ink: six colors, one per sentence."
        if shape.get("lineRepeat", 1) > 1:
            ink += " Each line printed twice (white, then pale-yellow band); copies identical."
        preamble = load_prompt("tool-qa-image.md").format(k=n_frames, layout=layout, ink=ink)
        ctx_blocks = [
            {"text": preamble},
            *({"image_path": p} for p in pngs),
            {"text": "End of images.", "cache": True},
        ]

    batches = [questions[b : b + args.qpb] for b in range(0, len(questions), args.qpb)]

    def ask(batch: list[dict]) -> dict | None:
        q_block = "\n".join(f"{i + 1}. {q['q']}" for i, q in enumerate(batch))
        messages = [{"role": "user", "content": [*ctx_blocks, {"text": q_block}]}]
        payload = {"messages": messages, "effort": args.effort}
        if args.cache_only:
            hit = QA_CACHE / f"{sha8(args.model, 'qa-tool-prod', json.dumps(payload, sort_keys=True, default=str))}.json"
            return json.loads(hit.read_text()) if hit.exists() else None
        return cached(
            args.model,
            "qa-tool-prod",
            payload,
            lambda: dict(
                zip(
                    ("text", "usage", "stop"),
                    llm_complete(keys, args.model, messages, max_tokens=args.max_tokens, effort=args.effort),
                )
            ),
            args.fresh,
        )

    with ThreadPoolExecutor(args.workers) as ex:
        answered = [(b, r) for b, r in zip(batches, ex.map(ask, batches)) if r is not None]
    if not answered:
        raise SystemExit(f"{label}: no answered batches")
    batches, replies = [b for b, _ in answered], [r for _, r in answered]

    rows_out = []
    for batch, qa in zip(batches, replies):
        for q, a in zip(batch, squad.parse_numbered(qa["text"], len(batch))):
            rows_out.append(
                {
                    "model": args.model,
                    "cond": label,
                    "type": q["type"],
                    "pos_rel": q["pos_rel"],
                    "q": q["q"],
                    "answer": a,
                    "golds": q["golds"],
                    "em": squad.exact_match(a, q["golds"]),
                    "f1": squad.f1(a, q["golds"]),
                    "strict": strict(a, q["golds"][0]),
                    "abstained": "unreadable" in a.lower(),
                }
            )
    u = {k: sum(r["usage"][k] for r in replies) for k in ("in", "out", "cache_w", "cache_r", "reasoning")}
    cost = u["in"] / 1e6 * price_in + u["out"] / 1e6 * price_out

    def mean(key: str, kind: str | None = None) -> float:
        sel = [r[key] for r in rows_out if kind is None or r["type"] == kind]
        return sum(sel) / len(sel) if sel else float("nan")

    summary = {
        "model": args.model,
        "cond": label,
        "seed": args.seed,
        "effort": args.effort,
        "n": len(rows_out),
        "imgs": n_frames,
        "chars": len(flow),
        "f1": mean("f1"),
        "em": mean("em"),
        "strict": mean("strict"),
        "f1_line": mean("f1", "line"),
        "f1_content": mean("f1", "content"),
        "strict_content": mean("strict", "content"),
        "f1_file": mean("f1", "file"),
        "abst": sum(r["abstained"] for r in rows_out),
        "tok_in_per_req": u["in"] / len(replies),
        "tok_out": u["out"],
        "reas": u["reasoning"],
        "cost": cost,
        "stop": next((r["stop"] for r in replies if r["stop"] == "max_tokens"), replies[-1]["stop"]),
    }
    if args.effort:
        label += f"-e{args.effort}"
    out_dir = RESULTS / f"bench-tool-{args.model.split('/')[-1]}-s{args.seed}-{label}"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "records.jsonl").write_text("\n".join(json.dumps(r) for r in rows_out))
    (out_dir / "summary.json").write_text(json.dumps([summary], indent=1))
    print(
        f"{label:<22} imgs={n_frames:>2} f1={summary['f1']:.3f} strict={summary['strict']:.3f} "
        f"line={summary['f1_line']:.3f} content={summary['f1_content']:.3f}/{summary['strict_content']:.3f} "
        f"file={summary['f1_file']:.3f} abst={summary['abst']} tok_in/req={summary['tok_in_per_req']:.0f} "
        f"${cost:.2f} stop={summary['stop']}"
    )


if __name__ == "__main__":
    main()
