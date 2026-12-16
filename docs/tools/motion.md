# motion

> Put an action that affects other omp sessions on this machine to all of them, and answer the ones put to this session.

## Source

- Entry: `packages/coding-agent/src/tools/motion.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/motion.md`
- Notices to the main agent: `packages/coding-agent/src/coord/bind.ts` (`MotionDesk`)
- Answer gate, tally and wording: `packages/coding-agent/src/coord/motions.ts`
- Room and wire protocol: see [mutex](./mutex.md)

## Input and availability

| Argument | Meaning |
| --- | --- |
| `op` | `propose`, `vote`, `withdraw` or `list` |
| `text` | `propose`: the action, what it interrupts, and for how long |
| `id` | `vote`, `withdraw`: the motion; optional when only one applies |
| `vote` | `aye`, `hold` or `nay` |
| `reason` | `vote`: required for `hold` and `nay` |

The tool exists when `motion.enabled` is set (default `false`). It is discoverable, so with tool commands on it runs inside `bash`: `motion propose --text "reboot the build host, 5 minutes down"`. Only a top-level agent proposes and votes (the main agent of a session, including an ACP session's agent); a subagent, a `/tan` clone or an advisor may `list`.

## Who is asked

Every interactive omp session on the machine with `motion.enabled`, except the mover, at the moment the motion is moved. A session started later sees the motion in its widget and is not asked. A session that holds a mutex and exits is dropped from the count after 60 seconds; one that relaunches with the same process id inside that time keeps its seat. A session that holds nothing keeps its seat in the motions it was asked for those 60 seconds too; outside a daemon re-exec, one asked in no open motion leaves the room when its last connection closes. Headless runs, RPC and ACP sessions, and subagents are never asked. Neither is a session whose main agent has no `motion` tool, for example one started with `--tools read,bash`, or one where both `motion.enabled` and `mutex.enabled` were turned off since it joined.

## Answers and outcome

| Answer | Meaning | Effect |
| --- | --- | --- |
| `aye` | Nothing of this session is in the way | Counts toward carrying |
| `hold` | Work of this session is in flight; `reason` says what and how long | The motion stays open until this session votes `aye` |
| `nay` | The action must not happen now; `reason` says why | The motion fails at once |

A motion carries when every session asked has voted `aye`, which is immediately when no other session is asked. It fails on the first `nay`. A session can change its answer while the motion is open. There is no deadline: a session that does not answer keeps the motion open until it answers, exits, the mover withdraws, or an operator forces it.

The mover gets the outcome as the result of a background job (type `coord`), so `wait` blocks on it. A carried or forced motion completes the job with `Go ahead.`; a failed or withdrawn one fails the job with every `nay` and `hold` and its reason. Cancelling the job withdraws the motion. One open motion per agent, not counting those a mutex opens; `withdraw` without `--id` takes back the calling agent's own, and the room refuses to withdraw another agent's.

## How a session is made to answer

- The motion reaches the main agent as a message from the mover's address (`agent://<pid>`). A busy agent reads it at its next step boundary; an idle one is woken with a turn; an agent blocked in `wait` is released.
- Once the notice is in the main agent's context, every tool call is refused until the session has answered with `motion vote`. A `motion vote` lifts the refusal when it stands alone in its `bash` command (or is a direct `motion` call with `op: vote`), carries a vote value (and a reason for `hold` and `nay`), and names a motion this session owes, or names none while exactly one is owed; the other calls of the assistant message it comes in are lifted with it. `motion list`, `propose`, `withdraw` and a `motion vote` chained with other commands do not. A `motion` line the shell splitter cannot take apart (a backtick, `$(`, a heredoc or a group) is refused with a note on how to write it: alone, with a single-quoted reason without those characters.
- A session that voted `hold` is asked again when its main agent goes idle with no background job or subagent running, at most three times per motion, and not at the end of the turn the asking itself started. A `hold` the operator gave with `/motion hold` is not asked again: lifting it is the operator's to do.
- A busy main agent is told the outcome of a motion it was asked at its next step boundary. An idle one is not woken for it.

## A mutex that needs a motion

`mutex acquire` with `motion: true`, or of a mutex one of whose `mutex.guards` rules sets `motion: true`, takes its place in line as usual. When the claim is first, the room opens a motion with the acquire's `reason` as its text. The mutex is held only once that motion carries; if it fails or is withdrawn the claim is dropped and the next in line is asked. A guard rule with `motion: true` passes only a holder whose motion carried.

```yaml
motion:
   enabled: true
mutex:
   enabled: true
   guards:
      - mutex: server-reboot
        pattern: '\b(reboot|poweroff)\b'
        motion: true
        message: Say in the reason what goes down and for how long.
```

## Operator surface

- Above the editor in every session with `motion.enabled`: each motion led by `answer owed` when this session has yet to answer, else `open` or its outcome; then every session asked with the mark of its answer (`✓` aye, `◐` hold, `✗` nay, `○` none yet), counts instead of names past six sessions, and up to three `hold` and `nay` reasons. A settled motion stays for 30 seconds. Session titles are cut to 60 columns, and fewer on an answer line.
- The motion lines and the [mutex](./mutex.md) lines share the dock's ten-line widget cap. When it cuts lines, the last line counts them and names `/motion`, `/mutex` or both. The cap keeps first the mutexes this session holds or waits for, then each motion's headline with its answer line (a motion this session owes first, then open ones, then settled ones), then the reasons, then the other mutexes.
- The widget follows `motion.enabled` and `mutex.enabled` as they change: turning one on or off adds or removes its own lines at once, with no restart.
- `/motion` lists open and just-settled motions. After a verb that takes an id, the command's completion menu offers the motions it can act on as `#N` with the motion's text, in place of the GitHub reference menu; Enter on a fully typed `#N` submits the command.
- `/motion aye|hold|nay [#id] [reason]` answers for this session in the operator's name. An id is written `#3`; text that starts with a bare number, such as `/motion hold 5 minutes left`, is the reason.
- `/motion force [#id]` carries an open motion whatever the answers; `/motion withdraw [#id]` takes back a motion of this session whichever of its agents moved it (the operator's withdraw is scoped to the session, not to an agent). Neither takes more than the id.
- `/motion hide [#id]` takes the named motion, or every one shown, off this session's widget. A hidden motion comes back when it settles, so its outcome is still shown; `/motion show` brings every hidden one back. Hiding changes nothing for the room or the agents.

## Limits

- The room is per machine. A session on another machine using the same server is not asked.
- A session answers from what its model knows. Work it started outside omp's job tracking is only protected if the model remembers it.
