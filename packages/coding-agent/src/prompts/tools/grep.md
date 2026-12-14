Rust regex then PCRE2; case-sensitive, respects gitignore, `\n`/`\\n` spans lines. skip paginates files. path: `;` joins files/dirs/URLs/globs (default `.`); f.ts:2-5 file only. `*.ts` any depth, `dir/*.ts` direct, `**` recursive, `!glob` excludes.
{% if hasFind %}Behavior/unknown symbol → `find`; literals/regex → `grep`.{% endif %}
{% if eagerDelegation %}Multi-round search MUST use {% if scoutAvailable %}Task + scout{% else %}Task{% endif %}, not chained calls.{% endif %}
