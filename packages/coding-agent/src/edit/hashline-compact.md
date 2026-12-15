Quoted changes: [path] then SUB, -old and +new rows. Exact substring once per file or listed line (SUB 2,9). SUB *N only for explicit replace-all with exactly N matches. Otherwise copy latest read/grep/edit header. Batch disjoint original targets; create with write.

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
