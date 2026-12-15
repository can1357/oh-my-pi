Quoted old and new (not just desired output)? Use edit FIRST, even for multiple changes. [path] then SUB per original change. Use the shortest unique exact fragment including a word. Match once in file or once per listed line. -/+ each old/new row. Preserve literal backslashes: JSON "\\u1234" matches source "\u1234".

```text
*** Begin Patch
[f.ts]
SUB 2,9
-typo
+fixed
SUB
-a !==
+a ===
*** End Patch
```

Before any structural edit (including removing wrappers): one numbered read :N+40 per hinted region. No :raw. Grep only for unknown locations without quotes. Copy [path#TAG]. Never use -old rows here. PUT N: replaces with +TEXT rows (+ blank); CUT N deletes. N.=M inclusive; N* block opener incl. decorators/docs. PUT <N: before, >N: after, >N*: after block, >$: append. Move: check for a blank before the source. If orphaned CUT it separately, then CUT 3.=5 @x and PUT <7 @x (no body/colon). REM delete, MV DEST last. Batch disjoint original lines. Read unseen rows; write creates.
