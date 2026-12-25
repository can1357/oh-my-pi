{% if budgetStop %}
{% if structured %}
{% if workPool %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. MUST call `yield` NOW. The run is cut off a few requests after this one, so send every remaining numbered `key` right away, in parallel where you can; a rejected `key` must be resent.

- Send one `yield` per remaining numbered `key`: the report in `data` (`type` omitted) for a finished item, `error` saying what is missing for an unfinished one. A key left out fails the whole batch, the items already sent included.
- Do NOT call another tool or resume assignment; do not investigate further.
</system-reminder>
{% else %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. MUST call `yield` NOW with best final report from completed work.

- Consolidate all gathered value; mark remaining gaps incomplete, do not investigate further.
- Do NOT call another tool or resume assignment.
- Terminal `yield` only: report in `data`, `type` omitted.
</system-reminder>
{% endif %}
{% else %}
<system-reminder>
Request budget crossed; in-flight turn stopped → forced wrap-up. Tools disabled. Reply NOW with best final report from completed work; this message is your result.

- Consolidate all gathered value; mark remaining gaps incomplete, do not investigate further.
</system-reminder>
{% endif %}
{% else %}
<system-reminder>
Last turn had no tool call → session idle. Reminder {{retryCount}} of {{maxRetries}}.
{% if retryCount >= maxRetries %}
{% if workPool %}

This is the last reminder. Call `yield` now; do not call any other tool. Send one `yield` per remaining numbered `key`, in parallel where you can: a key left out fails the whole batch, the items already sent included. The run ends when every `key` is submitted; resend a rejected `key`. For each key, first applicable:
1. **Yield the item** — `yield` its numbered `key` with its report in `data`, `type` omitted. If it is incomplete, yield what you have and say what is missing.
2. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): `yield` that `key` with `error` describing attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

{% else %}

This is the last reminder. Call `yield` now; do not call any other tool. First applicable:
1. **Yield the result** — terminal `yield` with the whole result in `data`, `type` omitted. It replaces any sections already sent, so include their content. If the work is incomplete, yield what you have and say what is missing.
2. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): describe attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

{% endif %}
{% else %}
{% if workPool %}

Every turn MUST end with a tool call. First applicable:
1. **Resume work** (items remain and you are not submitting one): call next intended tool (edit, write, bash, grep, etc.). NEVER treat this reminder as forced stop.
2. **Yield an item** — once an item is done: `yield` with its numbered `key` and its report in `data`, `type` omitted; the run completes when every item is submitted.
3. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): `yield` that item's `key` with `error` describing attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

Default option 1 unless an item is done or blocked.

{% else %}

Every turn MUST end with a tool call. First applicable:
1. **Resume work** (assignment incomplete and not recording an incremental section): call next intended tool (edit, write, bash, grep, etc.). NEVER treat this reminder as forced stop.
2. **Yield incremental section** — only if useful: call `yield` with non-empty `type: string[]`; matching sections accumulate; task continues.
3. **Yield success** — only if genuinely complete: terminal `yield` carrying the report in `data`, `type` omitted.
4. **Yield error** — only for a real, concrete, nameable blocker (missing file, unavailable API, contradictory spec): describe attempts and exact blocker. NEVER fabricate a "forced immediate-yield" or "system reminder required termination" reason; reminder not a blocker.

Default option 1 unless work done, blocked, or ready for an incremental section.

{% endif %}
{% endif %}
NEVER end this turn with text only.
</system-reminder>
{% endif %}
