Edit existing files; create with `write`. Copy `[PATH#TAG]` (4 hex) from latest `read`/`grep`/edit. Batch disjoint ops per file using original numbers.

```text
*** Begin Patch
[file.txt#A1B2]
PUT 3:
+replacement
*** End Patch
```

- `PUT N:` replace line; `PUT N.=M:` inclusive range; `PUT N*:` block.
- `PUT <N:`/`PUT >N:` insert before/after; `PUT >$:` append. `PUT >N*:` after block; inside, insert BEFORE closing brace.
- `CUT N`/`CUT N.=M`/`CUT N*` delete and capture. Move: `CUT 3* @x` then `PUT <8 @x`. Paste with ` @name` instead of colon/body. Names persist; anonymous paste only at gaps in same call.
- `REM` delete file; `MV DEST` rename last (quote spaces).

After `:` one or more `+TEXT` rows, verbatim indent, any length. `+` blank, `+-`/`++` literal signs. No old/context rows, partial expressions or restyling.
`*` needs multiline opener, not closer/inner statement. Start at first decorator/attribute/doc comment; standalone comments need ranges. Markdown headings include deeper sections; end inserted sections blank.
Reuse returned tags/numbers. Read unseen, clipped or folded ranges first. On rejection verify shown rows before retrying.
