Start with `@@:open path`. Put one or more operations under it; repeat the file header to edit another file in the same call. Use text from a read or the user's quote. Every hunk matches the original file, not the result of earlier hunks; only a hunk overlapping an earlier one is located in that hunk's result, never in the text it wrote, and the reply notes it. Keep hunks disjoint; combine overlapping changes in one hunk or send separate calls.

`@@:find` takes literal old lines, then `@@:rep` takes literal new lines. Keep indentation; include distinctive surrounding lines on both sides when needed. `@@:rep` edits one unambiguous match; `@@:repn` edits every match, matching whole words for a bare identifier. A replacement header with no body rows deletes; a blank body row replaces with a blank line.

```text
@@:open queue.ts
@@:find
function drain() {
  flush(1);
@@:rep
function drain() {
  flush(2);
@@:find
retrunValue
@@:repn
returnValue
```

A literal `…` row on the old side captures omitted text; put `…` on the new side to reuse it. A Find whose `…` the file holds verbatim (prose ellipses, `……`) matches as plain text. For insertion beside a unique anchor, follow its `@@:find` body with `@@:before` or `@@:after` and raw new lines.

Headers start at column zero; any other column-zero `@@:word` or bare `@@:` row is an error. For a literal source row equal to a header (including `@@:open path`) or shaped like one, prefix it with `\` in the Find or action body. If that row already has leading backslashes, add one more. Other source rows are unchanged. A final `*** End Patch` row ends the payload instead of joining the last body; write `\*** End Patch` to keep it as text.
