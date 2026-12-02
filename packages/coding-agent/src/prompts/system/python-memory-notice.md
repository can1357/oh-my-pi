<system-reminder>
{% for entry in entries %}
{% if entry.released %}
Python eval kernel was unused for {{ entry.released.idleTurns }} turns at {{ entry.released.before }}: the host cleared {{ entry.released.caches }} `functools` cache(s) of functions defined in cells and ran `gc.collect()`; now {{ entry.released.after }}. Cached calls recompute on next use.
{% endif %}
{% if entry.reset %}
Python eval kernel holds {{ entry.reset.size }}. Once its state is no longer needed, you SHOULD reset it (`eval` with `reset: true`), then re-run only the setup you still need. Until then, `del` large globals you are done with; AVOID unbounded caches (`lru_cache(maxsize=None)`) over large data.
{% endif %}
{% endfor %}
</system-reminder>
