Shrink your own context before the next model request by moving bulky old content out of it.

The shake runs after this tool call returns, at the boundary before your next request:
- `elide` (default): replaces old tool results with short placeholders. The newest ~16k tokens stay untouched, and a pass that would free under ~4k tokens changes nothing.
- `thinking`: drops reasoning blocks only.
- `images`: drops image blocks only.

Every elided placeholder names a `local://N.log` artifact; `read` it to get the original back.

Call it when old tool output you no longer need fills your context, e.g. after finishing one phase of a long task and before starting the next. Settings can refuse it while context usage is low or for a number of requests after the last accepted call; the refusal says which.
