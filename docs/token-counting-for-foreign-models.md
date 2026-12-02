# How to implement token counting for foreign models

Start with the model revision, not the API protocol. Two models behind the same endpoint can count the same text differently. If the publisher ships a tokenizer, pin its revision and check its counts against the hosted model before building anything new. If the provider exposes only an input-token total, you can still build an offline **content counter**. You don't need token IDs to answer “will this text fit?”

This guide uses TypeSafe's `jev-1.13.0` as the worked example. The target was the cost of the `state` string in a System One judgment, not the cost of its questions or the entire request. The method generalizes; the frame size, splitting rules and vocabulary below do not.

## 1. Turn the usage field into a measurement of text

Hold the endpoint, model and request body fixed except for one text field. For Jev the probe kept `questions` at `{"q":{"type":"noul","instructions":"Is it?"}}` and read `usage.input_tokens`. An empty `state` reported **269**, `hello` reported **270**, and `tokenize` reported **272**. For that request shape:

```text
cost(text) = usage.input_tokens(state = text) − usage.input_tokens(state = "")
```

Check that subtraction works at the edges: try leading and trailing spaces, punctuation and newlines, and repeat the same probes. A template that merges with the start of the string can have a stable empty baseline but a *variable* contribution to nonempty requests. If empty input is rejected, compare pairs inside a fixed, tested context; don't assume the reference text costs zero. Keep request framing outside the content counter.

Cache each successful observation by resolved model revision, endpoint, request shape and exact input. Preserve the raw total; don't normalize cache keys or trim strings. Batch within provider limits and verify overlapping probes before pooling results from two endpoints. A cached raw observation can test many hypotheses without another paid request.

## 2. Separate normalization and splitting from vocabulary

Choose inputs on which two hypotheses **predict different counts**. On Jev, `é` and `e` + U+0301 both cost one. That's consistent with canonical composition, but it doesn't distinguish NFC from NFKC. A nonbreaking space followed by `x` costs two; an ordinary space followed by `x` costs one. NFKC would turn the first string into the second. Together with the canonical pairs, the measurements support NFC without compatibility folding.

A *pre-tokenizer* cuts normalized text into pieces that the merge algorithm processes independently. To test a candidate splitter, measure the original string and each piece separately:

```text
cost(text) == sum(cost(piece) for piece in candidate_split(NFC(text)))
```

A mismatch rules out the proposed independent split. A match alone proves little: a splitter that never cuts always passes. Compare candidates on contractions, ASCII digit runs, case transitions, CRLF, and letters with combining marks. English alone didn't distinguish the Qwen-style candidates; multilingual text exposed the need to keep marks with letters. On 34,019 cached strings that at least one candidate split and whose pieces had all been probed, the Qwen3.5 splitter was additive on all 34,019. That justified reusing the scanner, **not** adopting Qwen's vocabulary or inferring Jev's model architecture.

## 3. Measure which pieces can form, and in what order

A piece can cost one in isolation without being available inside a longer piece. On Jev, `token` costs one but `tokenize` costs three. Test two different questions:

- **Whole-piece lookup:** for a candidate `x` that survives normalization as one pre-token, is `cost(x) == 1`?
- **Interior lookup:** choose padding `P` and `S` that keeps `P + x + S` in one pre-token but cannot merge with `x`. Exclude a whole-piece hit on the padded string. Then `cost(P + x + S) − cost(P + S)` measures the interior cost, provided the pads themselves cost the same together as apart.

Save the input and count that distinguish each decision. Padding is part of the experiment, not a universal delimiter: `é` can merge with a following `t`. `世` worked around many ASCII letter sequences, but it can pair with a space. Cross-check with a second padding. For invalid-in-isolation UTF-8 fragments, whitespace runs or punctuation ending in a newline, build **valid strings whose predicted count changes** when the candidate is enabled. Don't classify an unmeasurable piece as absent.

Then hold the candidate vocabulary fixed and compare algorithms. In Jev, `ool` and `ean` are both available interior pieces, so a minimum-piece segmentation would give `oolean` two tokens. The API says **three**. Ranked byte-pair encoding (BPE) explains why: a higher-priority merge forms `le` across the proposed `ool | ean` boundary. Test rank orders on these disagreements rather than scoring a corpus of words every candidate prices at one.

The resulting Jev counter is small enough to specify directly:

```text
for each Qwen3.5 pre-token in NFC(text):
    if its UTF-8 bytes are in the measured whole-piece set: count 1
    otherwise, split its bytes into independent 512-byte windows
    in each window, start with bytes and merge the lowest-o200k-rank
        adjacent pair whose concatenation is in the measured base set
    count the remaining pieces across all windows
```

The [packed tables](../crates/natives/data/README.md) contain **144,562 whole-piece entries** and **53,622 base entries**. The distinction matters: do the whole-piece lookup *before* windowing, and don't let a whole-only entry participate in a merge. The 512 limit is in **bytes**, not characters: a long Lao piece exposed a window boundary inside a UTF-8 character. These are measured rules for Jev, not defaults for the next backend.

## 4. Validate against the provider, not against your own port

Compare exact counts per string, not just totals or average error: an undercount and an overcount can cancel. Shorten each mismatch until it distinguishes competing explanations. One Jev miss involving U+4E50A needed **two** byte-fragment membership changes together; neither change fixed it alone. Keep these witnesses as regression cases.

Freeze the rules and tables before drawing a fresh holdout. Include real code and prose across scripts, plus generated inputs that stress whitespace, Unicode composition, and lengths on either side of suspected byte boundaries. The final Jev reconstruction matched **638,573 recorded probes**; the **3,991 fresh probes** taken after the last fit all matched. The replay total includes data used to fit the model; it is not a second independent test. The [checked-in fixture](../crates/natives/fixtures/jev.json) preserves 400 provider measurements for offline regression tests. None of this establishes token IDs or guarantees equality on every possible string. If held-out errors remain, report their direction and size and label the counter an estimate.

### When the vocabulary was retrained

Gemini 4 Hydrogen shows what changes when a provider retrains a known tokenizer instead of reusing one.

- **Check the provider's token API against billing.** Vertex `computeTokens` and `countTokens` list Hydrogen text as plain Gemma 3 tokens, but billed usage differs: `風が` is listed as 2 tokens and billed as 1. Only billed usage observes the serving tokenizer.
- **Start from the nearest base and measure the edits.** Hydrogen bills like Gemma 3's SentencePiece BPE with 54,977 pieces removed and new ones added. A Gemma 3 piece counts as removed when it costs more than 1 between neutral pads. The new multi-character pieces appear in no public vocabulary, so the candidates come from the current model: test each adjacent token pair between `\x01` pads, 64 pairs per request, and bisect only groups whose count deviates. Re-measure every hit alone. Pairs from billed texts the model miscounts are new pieces 2–5% of the time; pairs from unbilled text, about 1%.
- **Refit the merge order of shared pieces.** A retrained vocabulary also reorders the pieces it kept: ` aluetta` bills 3 although ` alu` and `etta` are each one token. Score moves are cheap to test with a pure-Python mirror of the BPE, once the mirror matches the real encoder on every billed text.
- **Filter injected prompts.** Vertex adds hidden text for some words and topics (+17 to +698 tokens), and bisection can turn one injected half into a negative count for the other. Take the minimum over several pad contexts, and drop any count larger than the text's UTF-8 byte length. Some texts are injected in every context: a Turkish phrase naming the Turkish presidency always billed +107, padded or not, while other rows were injected on one measurement and not another. So check large outliers against the known injection sizes, and re-measure them; one injected Vietnamese paragraph put that language's holdout error at 28.7%.

With 13,262 measured additions and 827 merge-order overrides, the [Gemini 4 counter](../crates/natives/data/README.md) is off by 1.13% on 655 held-out paragraphs and exact on 280 of them. On the same paragraphs, the calibrated estimate it replaced is off by 2.27%, and Gemma 3 by 4.28%. It still over-counts, so missing pieces dominate the remaining error. If Hydrogen kept Gemma 3's vocabulary size, tens of thousands of new pieces remain unmeasured; the yield per probe had fallen below 1% when the campaign stopped.

## 5. Ship the measured contract in `utok`

1. Add the family to [`utok::Encoding`](../crates/natives/src/utok/mod.rs). Reuse a splitter or rank-table implementation only for the stages that matched. The [Jev backend](../crates/natives/src/utok/jev.rs) implements `count`; `encode` returns `None` because even a perfect count cannot identify the provider's token IDs.
2. Embed versioned tables and document their source and regeneration inputs. The [Jev packer](../crates/natives/tools/pack-jev.ts) preserves o200k ranks and leaves nonmember slots empty; the rank is a merge priority, not a recovered Jev ID. Test the provider fixtures across UTF-8, UTF-16 and UTF-32, as in the [Jev tests](../crates/natives/src/utok/tests/jev.rs).
3. Expose the family through the [native token bindings](../crates/natives/src/tokens.rs) and regenerate their declarations. For a chat model, route it through the [catalog tokenizer resolver](../packages/catalog/src/model-tokenizer.ts) and the [agent's encoding map](../packages/agent/src/tokenizer.ts). A judge that is called directly can select its encoding explicitly:

   ```ts
   import { countTokens, Encoding } from "@oh-my-pi/pi-natives";

   countTokens("tokenize", Encoding.Jev); // 3 content tokens, not 272 request tokens
   ```

Budget the actual text you send and reserve room separately for framing. A character cap is not a token cap: in the Jev investigation, 60,000 characters of Russian cost 51,371 content tokens and the judge rejected the request. If you need the **longest** prefix that fits, don't binary-search prefix counts as though they only increase. Jev counts `SEL`, `SELE`, `SELECT` as **1, 2, 1**. At a budget of one, stopping at the first overflow discards `SELECT`, even though it fits.
