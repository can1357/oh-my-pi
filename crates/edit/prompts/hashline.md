Quoted old and new (not just desired output)? Use edit FIRST, even for multiple changes. [path] then SUB per original change. Minimize each -/+ pair: use only the changing substring plus enough to match once in file or per listed line (SUB 2,9). SUB *N only to replace all N copies. -/+ each old/new row. Preserve literal backslashes: JSON "\\u1234" matches source "\u1234".

```text
*** Begin Patch
[f.ts]
SUB *2
-x.value++
+x.value--
*** End Patch
```

Before any structural edit (including removing wrappers): one numbered read :N+40 per hinted region. No :raw. Grep only unknown unquoted locations. Copy [path#TAG]. Never use -old rows here. PUT N: replace (+TEXT rows, + blank); CUT N delete. N.=M inclusive; N* block opener incl. decorators/docs. PUT <N: before, >N: after, >N*: after block, >$: append. Move: check for a blank before the source. If orphaned CUT it separately, then CUT 3.=5 @x and PUT <7 @x (no body/colon). REM delete, MV DEST last. Batch disjoint original lines. Read unseen rows; write creates.
