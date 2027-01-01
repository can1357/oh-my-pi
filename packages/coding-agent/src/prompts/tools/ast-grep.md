Structural code search via ast-grep. Use when syntax shape matters more than text (calls, declarations, language constructs).

<instruction>
- Narrow each call to one language. `pat` is ONE AST pattern; separate calls for unrelated patterns.
- Set `lang` when extension inference is ambiguous (for example, `cpp` for `.h`); `.cu` and `.cuh` infer as C++.
- `$NAME` captures one node; `$_` matches without binding; `$$$NAME` zero-or-more; `$$$` zero-or-more unbound.
  - Use `$$$NAME`, NOT `$$NAME` (invalid). Names UPPERCASE, whole node — `prefix$VAR` fails.
- Same metavariable twice → MUST match identical code (`$A == $A` matches `x == x`, not `x == y`).
- Patterns MUST parse as single AST node. Non-standalone → wrap: `class $_ { … }`.
- C++: a trailing `;` matches only calls that are whole statements, so omit it: `$CALLEE($ARG)`, `doThing($$$)`. The exception is `ns::doThing($ARG)`, which matches nothing without `;`; use `grep` to find qualified calls inside expressions.
- C++: `f($$$)`, `ns::f($$$);`, `$R.f($$$)`, `$R->f($$$)`, and `f<$T>($$$)` match different calls. Search each form, or use `grep`, before concluding that there are no others.
- TS: tolerate annotations — `async function $NAME($$$ARGS): $_ { $$$BODY }`.
- Declaration forms are distinct — `function foo`, method `foo()`, `const foo = () => {}`; search the right form before concluding absence.
- Loosest existence check: `pat: "executeBash"` with narrow `path`.
</instruction>

<critical>
- AVOID repo-root scans — narrow `path` first.
- Parse issues = query failure, not absence: fix pattern or tighten `path` before concluding "no matches".
{% if eagerDelegation %}- Broad cross-subsystem exploration → {% if scoutAvailable %}Task tool + scout{% else %}Task tool{% endif %} subagent first.{% endif %}
</critical>
