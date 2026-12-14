<system-notice>
A {{operation}} is in progress with {{count}} unresolved path(s){% if kinds %}: {{kinds}}{% endif %}{% if ours %} (ours = {{ours}}{% if theirs %}, theirs = {{theirs}}{% endif %}){% endif %}.
{% if listed %}
- MUST `read merge://` before resolving: it lists every unresolved path with its conflict blocks and registers them as `conflict://<N>`.
- Resolve per block (`write({ path: "conflict://<N>", content })`) or per path or glob (`write({ path: "merge://", content: "<path or glob>: @ours|@theirs|@delete|@worktree|@union" })`).
{% endif %}
{% if nonUtf8Paths %}
- {{nonUtf8Paths}} unresolved path(s) have names that are not valid UTF-8, so `merge://` cannot address them: list them with `git diff --name-only --diff-filter=U` and resolve them with git.
{% endif %}
- When `merge://` reports no unresolved path and no leftover marker, continue with `{{continueCommand}}`.
</system-notice>
