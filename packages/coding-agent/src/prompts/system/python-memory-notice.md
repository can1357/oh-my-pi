<system-reminder>
{{#each entries}}
{{#if released}}
Python eval kernel was unused for {{released.idleTurns}} turns at {{released.before}}: the host cleared {{released.caches}} `functools` cache(s) of functions defined in cells and ran `gc.collect()`; now {{released.after}}. Cached calls recompute on next use.
{{/if}}
{{#if reset}}
Python eval kernel holds {{reset.size}}. Once its state is no longer needed, you SHOULD reset it (`eval` with `reset: true`), then re-run only the setup you still need. Until then, `del` large globals you are done with; AVOID unbounded caches (`lru_cache(maxsize=None)`) over large data.
{{/if}}
{{/each}}
</system-reminder>
