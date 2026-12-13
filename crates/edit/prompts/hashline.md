Edit existing files; create with `write`. Known line or block? `read` its range directly, not grep first. Combine distant ranges (`f.ts:5-9,90-95`). For unknown locations, one `grep` with alternatives if available; edit complete hits directly.

Copy `[PATH#TAG]` (4 hex) from latest read/grep/edit. Batch disjoint ops using original line numbers per file:
```
*** Begin Patch
[a.ts#1A2B]
PUT 3:
+    return x;
[plan.md#3C4D]
PUT >2:
+- item
*** End Patch
```
`PUT N:` replace one line; `PUT N.=M:` inclusive range; `PUT N*:` block. `PUT <N:`/`PUT >N:` insert before/after; `PUT >$:` append. `PUT >N*:` after block, not inside; insert before closing brace for inside.
`CUT N`/`CUT N.=M`/`CUT N*` delete and capture. Move: `CUT 3* @x` then `PUT <8 @x`. Paste uses ` @name` instead of colon/body. Names persist; anonymous only at gaps in this call. `REM` delete file; `MV DEST` rename last (quote spaces).

After `:` one or more `+TEXT` rows, preserving indent. `+` blank; `+-`/`++` literal signs. No old/context rows, partial expressions or restyling.
`*` needs multiline opener, not closer/inner statement. Start at first decorator/attribute/doc comment; standalone comments need ranges. Markdown headings include deeper sections; end inserted sections blank.
Read unseen, clipped or folded lines first. Reuse returned tags/numbers. Check revealed rows before retrying.
