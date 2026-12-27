```
{% if py %}
completion(prompt, *, model?="default"|"smol"|"slow"|"m<N>"|"@role", system?=None, schema?=None) → handle
{% else %}
await completion(prompt, { model?: "default"|"smol"|"slow"|"m<N>"|"@role", system?, schema? }) → handle
{% endif %}
    Returns at once; `.wait()` returns text (parsed with `schema`). Stateless, no tools/history.
    `model` is a tier, a user-tagged model agent name (`m<N>`) to run that pinned model, or `"@role"` for a configured model role name from settings `modelRoles`: the first available model it lists answers; `retry.fallbackChains` entries are tried on failure. `@default`, `@smol` and `@slow` name the tiers, so they behave exactly like `"default"`, `"smol"` and `"slow"`.
{% if py and js %}
    JS: ONE trailing object — `h = await completion(prompt, { model, system, schema })`; without `await`, `.id` is undefined. `.wait()` returns a Promise.
{% else %}
{% if js %}
    Without `await completion(…)`, `.id` is undefined. `.wait()` returns a Promise.
{% endif %}
{% endif %}
{% if py %}
await judge(state, questions, *, images?=..., audio?=..., videos?=..., documents?=..., media?=...) → `{id: answer}`
{% else %}
await judge(state, questions, { images?, audio?, videos?, documents?, media? }) → `{id: answer}`
{% endif %}
    Typed judgment over one `state` ({% if py %}str{% else %}string{% endif %} | JSON object | JSON array | {% if py %}None{% else %}null{% endif %} when evaluating media alone on a media-only backend).
    - Pass split fields (`images`, `audio`, `videos`, `documents`) or an ordered `media` list (mutually exclusive) of local paths, HTTP(S) URIs, or structured attachment objects (`{ path | uri | data, mimeType?, resolution?, processing?, detail? }`).
    - Every question sees the same state and is answered independently: batch independent questions into one call.
    - Cheap and fast (TypeSafe when credentialed, else the tiny/smol chat model); prefer over `completion()` for classification, yes/no, ranking.
    - Two or more states → `{% if py %}judge_batch{% else %}judgeBatch{% endif %}`, never a loop of `judge()`.
    - The judge does not reason: ask explicit, atomic questions about observable facts and combine the answers in code. Not "is this spam?" but "promises an unexpected prize?", "sender name conflicts with email domain?", "pressures to act fast?".
    `questions`: `{id: q}` where q is one of
      `{type: "choice", instructions, criteria: {label: rubric | {% if py %}None{% else %}null{% endif %}, …}}` → `{choice, probabilities: {label: p}, confidence}` (≥2 labels)
      `{type: "bool", instructions, criteria?: {true?: {% if py %}str{% else %}string{% endif %}, false?: {% if py %}str{% else %}string{% endif %}}}` → `{bool: P(yes)}`
      `{type: "score", instructions, criteria: [lowest, …, highest]}` → `{score, probabilities: {"0": p, …}, confidence}`
        (≥2 levels; score is the probability-weighted level index)
      `{type: "box", instructions, image?: 0}` → `{box: {top, bottom, left, right}, confidence}`: where the target `instructions` names is in `images[image]`, edges as 0–1 fractions of its height and width
        (TypeSafe Jev 1.14+ only; ask a `bool` first when the target may be absent, since a box always comes back)
{% if py and js %}
    JS: ONE trailing object — `await judge(state, questions, { images, audio, videos, documents, media })`.
{% endif %}
{% if py %}
judge_batch(states, questions, *, concurrency?=32, retries?=1, min_ok?=1, intent?=None, images?=..., audio?=..., videos?=..., documents?=..., media?=...) → JudgmentBatch
{% else %}
await judgeBatch(states, questions, { intent?, concurrency?, retries?, minOk?, images?, audio?, videos?, documents?, media? }) → JudgmentBatch
{% endif %}
    Media attachments accept local paths, HTTP(S) URIs, or structured attachment objects; batch attachments map each state key to its list (array inputs use zero-based index keys).
    Multimodal requests skip candidates without support for the requested modalities, never silently drop media, and fail if no compatible judge remains.
    Same `questions` over every state (`{key: state}` or a list keyed by index), run and owned by the host — it outlives the cell.
    - `concurrency` is capped at 32.
    - `intent` is an optional nonempty progress/job label (default `"Judging"`).
    Returns at once; pull settled items in bounded slices across cells:
    - `await b.drain(timeout?)` (seconds; omitted waits for the next item) → {% if py %}`[(key, item)]`{% else %}`[[key, item]]`{% endif %} settled since the last drain
      (`[]` on timeout or once the run is done; `item.ok` → `item.answers`, else `item.error`; item failures never raise)
    - `{% if py %}async for k, item in b.drain_iter(timeout){% else %}for await (const [k, item] of b.drainIter({ timeout })){% endif %}` until timeout or completion
    - `{% if not py %}await {% endif %}b.status()` → `{id, intent, done, total, failed, cost, running, model?, elapsedS, error?}`
    - `{% if not py %}await {% endif %}b.results()` → `{key: answers}` so far
    - `{% if not py %}await {% endif %}b.failed()` → `{key: error}`
    - `{% if not py %}await {% endif %}b.cancel()`
    - `{% if not py %}await {% endif %}b.close()` cancels it if running and releases it.
    `drain()` raises only when the run died wholesale (no judge, fewer than `{% if py %}min_ok{% else %}minOk{% endif %}` answered, or cancelled).
    `b.id` is an async job id:
    - completion auto-delivers a summary
{% if waitTool %}
    - the `wait` tool (not kernel `wait()`) blocks when you have nothing else to do
{% endif %}
    - `{% if py %}judge_batch.attach(id){% else %}await judgeBatch.attach(id){% endif %}` re-creates the ref after a reset.
{% if py and js %}
    JS: ONE trailing object — `b = await judgeBatch(states, questions, { intent, concurrency, retries, minOk, images, audio, videos, documents, media })`.
    - `await` every `b` method except `drainIter`, which you iterate with `for await (const [k, item] of b.drainIter({ timeout }))`.
    - `drain` yields `[key, item]` arrays.
    - `await judgeBatch.attach(id)`.
{% endif %}
```
