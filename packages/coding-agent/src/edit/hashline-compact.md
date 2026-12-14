Create with write. Copy latest read/grep/edit header; batch disjoint original lines.

```text
*** Begin Patch
[f.ts#AB12]
PUT 2:
+  return x;
*** End Patch
```

PUT N: replace, CUT N delete. `PUT N.=M:`/`CUT N.=M` inclusive; N* multiline opener incl. decorators/docs/attributes. Markdown includes subsections.
PUT <N: before, >N: after, >N*: after block, >$: append. Inside: before closer.
`+TEXT` lines verbatim (+ blank, ++/+- literal), no context. Move: CUT 3 then PUT <7; @name on both persists and allows span paste.
`REM` deletes file; `MV DEST` last (quote spaces). Read unseen/clipped/folded rows; verify retries.
