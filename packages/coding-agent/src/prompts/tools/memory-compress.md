Settle the pending OptMem compression: replace an aligned block of memories with one durable line.

Only the next block printed by `retain` or `memory_wake` is accepted; blocks are built in order. Keep what has lasting effect, drop what does not, and invent nothing. The raw log is untouched, so `memory_forget` can drop a bad summary and the next compression rebuilds it.

If the result names another compression, do it before your next action.
