Store ≥1 fact in long-term memory for future sessions.
{% if optmem %}OptMem keeps one line per memory (max {{entryBytes}} bytes): merge related detail, keep what has lasting effect, and never record a duplicate.{% endif %}

Use: durable, reusable knowledge—user preferences, project decisions, architectural choices; anything improving future responses. No ephemeral task state.

{% if globalScope %}`scope: global` stores an item in the shared bank every project recalls; reserve it for cross-project preferences and facts.
{% endif %}Each item MUST be specific, self-contained: who, what, when, why. Batch related facts per call; deduplicated and consolidated.
