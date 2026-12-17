# mutex

> Take, release or list named locks on resources that omp sessions on one machine, and the agents inside one session, share.

## Source

- Entry: `packages/coding-agent/src/tools/mutex.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/mutex.md`
- Wire protocol: `packages/coding-agent/src/coord/protocol.ts`
- Room (daemon module `coord`): `packages/coding-agent/src/daemon/modules/coord.ts`
- Client link: `packages/coding-agent/src/coord/link.ts`
- Guards: `packages/coding-agent/src/coord/guard.ts`
- Notices and subagent cleanup: `packages/coding-agent/src/coord/bind.ts`

## Input and availability

| Argument | Meaning |
| --- | --- |
| `op` | `acquire`, `release` or `list` |
| `name` | The mutex, for `acquire` and `release`: letters, digits and `. _ : / -`, at most 64 characters |
| `reason` | For `acquire`: what the agent will do while holding it; holders, waiters and operators read it |
| `motion` | For `acquire`: the mutex is held only after every other interactive session agreed (see [motion](./motion.md)). Set automatically when a guard of the mutex has `motion: true` |

The tool exists when `mutex.enabled` is set (default `false`). It is discoverable, so with tool commands on it runs inside `bash`: `mutex acquire --name build-host --reason "full rebuild"`.

## Behavior

- A mutex has no declaration. Naming it in `acquire` creates it, and it is gone once nobody holds or waits for it.
- The owner of a mutex is one agent of one omp process: the process id plus the agent id. Two subagents of one session contend like two sessions do.
- `acquire` on a free mutex returns at once. On a held mutex the agent joins a first-come line and the call returns a background job (type `coord`) that settles when the mutex is granted. `wait` blocks on that job and its result is delivered like any job result. Cancelling the job leaves the line. A session without a job manager blocks in the call instead.
- `release` gives a held mutex to the next in line, or leaves the line.
- When someone starts waiting, the holder is told by a message from the waiter's address (`agent://<pid>` for another session). An idle holder is woken by it.
- A subagent's mutexes are released when its run ends, in every kind of session: interactive, print, RPC and ACP. The main agent keeps its mutexes between turns. An ACP session that its client closes while the process keeps serving others gives back the mutexes of its main agent.
- A process that exits keeps its mutexes for 60 seconds, then they go to the next in line. A relaunch that keeps the process id (`restart.watchFiles`) comes back to what it held. The room survives an in-place daemon re-exec the same way: the sessions that answered motions keep their seats for the same 60 seconds even when they hold nothing, so a motion moved while they reconnect still asks them. Outside a re-exec a session that holds nothing and is asked in no open motion leaves the room when its last connection closes; one asked in, or moving, an open motion keeps its place for 60 seconds. A daemon that crashes loses every mutex.
- Without the daemon, or with a daemon of a build that lacks the `coord` module, `acquire` fails. Nothing is granted locally.

## Guards

`mutex.guards` lists tool calls that need a mutex. A call that matches a rule is refused before it runs unless the calling agent, or an agent it descends from, holds the rule's mutex. The refusal names the mutex, its holder and the `acquire` command. An agent without the `mutex` tool (a subagent whose tool list lacks it, or a session started with `--tools`) is told to ask its parent agent or the operator to take the mutex instead.

```yaml
mutex:
   enabled: true
   guards:
      - mutex: build-host
        pattern: '\bnix build\b.*--store ssh-ng://'
        message: One full build at a time; release when the build ends.
      - mutex: staging-db
        tool: "*"
        pattern: 'staging\.internal:5432'
```

| Field | Meaning |
| --- | --- |
| `mutex` | The mutex the call needs |
| `pattern` | Regex. For `bash` it runs over the command; for any other tool over the JSON of the arguments |
| `tool` | Tool the rule applies to; `*` for every tool. Default `bash` |
| `flags` | Regex flags |
| `message` | Text appended to the refusal |
| `motion` | The call needs a holder whose [motion](./motion.md) carried; acquiring the mutex opens that motion |

Project and `--config` entries are added ahead of the global list. A guarded call is also refused while the room cannot be reached, because the mutex cannot be proven held.

A tool that runs as a command inside `bash` (`github`, MCP tools and the other discoverable tools) is matched by its own name and the JSON of its arguments when it is dispatched, so a rule with `tool: github` guards it; rules for `bash` and `*` also see the whole command line. The `mutex` and `motion` commands are never guarded, so an agent can always take the mutex a guard asks for. A `bash` line is matched one command at a time (split at `;`, `&&`, `||`, `|` and newlines): the commands that run `mutex` or `motion` are skipped and the others are matched, so `mutex release --name x; ssh box reboot` is still guarded. A line the splitter cannot split (command substitution, heredocs, grouping) is matched whole, so a `mutex` or `motion` line of that kind is guarded too; its refusal then says how to write the command so it is read as one: alone, with a single-quoted reason without backticks or `$(`.

## Operator surface

- Each held mutex is one line above the editor in every session with `mutex.enabled`: name, holder, age, reason, and who waits. At most four mutex lines show, except that a mutex this session holds or waits for always has its line while the widget has room; the lines share the dock's ten-line widget cap with the [motion](./motion.md) lines, and a last line counts what was cut and names `/mutex` or `/motion`. The widget follows `mutex.enabled` as it changes. Session titles are cut to 60 columns.
- `/mutex` prints every mutex with its holder and line. `/mutex release ` completes the names of the held mutexes.
- `/mutex release <name>` takes a mutex from its holder, in any session. The holder's agent is told, and the next in line gets the mutex.
- A claim that is first in line while its motion is open reads `<holder> asks`.

## Limits

- The room is per machine and per daemon. Sessions on two machines, or a session started from a source checkout (its daemon is separate), do not see each other.
- A mutex is advisory outside the guards: nothing stops an agent from using a resource that no guard names.
