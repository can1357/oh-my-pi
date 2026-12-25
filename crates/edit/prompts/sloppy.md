Start with `@@:open path`. Put one or more operations under it; repeat the file header to edit another file in the same call. Files in another repository need their own call. Use text from a read or the user's quote. Every hunk matches the original file, not the result of earlier hunks. Keep hunks disjoint; combine overlapping changes in one hunk or send separate calls.

`@@:find` takes literal old lines, then `@@:rep` takes literal new lines. Keep indentation; include distinctive surrounding lines on both sides when needed. `@@:rep` edits one unambiguous match; `@@:repn` edits every match, matching whole words for a bare identifier. A replacement header with no body rows deletes; a blank body row replaces with a blank line. Blank rows after new text are spacing: to end a replacement with a blank line, extend both sides through the next line.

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

A literal `…` row on the old side captures omitted text; put `…` on the new side to reuse it. For insertion beside a unique anchor, follow its `@@:find` body with `@@:before` or `@@:after` and raw new lines.

Headers start at column zero. For a literal source row equal to a header (including `@@:open path`), prefix it with `\` in the Find or action body. If that row already has leading backslashes, add one more. Other source rows are unchanged.
