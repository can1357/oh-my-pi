Drop an OptMem summary that is wrong. Everything built on top of it is dropped too, and the next compression rebuilds them from the raw log, which is never changed.

Use a block id printed by `memory_wake`, `memory_zoom`, or a compression prompt. Prefer this over leaving a bad summary in the tree.
