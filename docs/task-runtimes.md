# Task runtimes (external agents)

> Status: core API landed; the ACP/`agy` adaptor is a separate reference
> repository built against this contract. Core does not ship an ACP, MCP, or
> vendor-specific runtime.

OMP's `task` tool normally runs an agent in-process on the built-in `"omp"`
runtime. A **task runtime** is an extension-registered backend that owns a
different agent loop. The first supported class is an **external** runtime: it
owns its system prompt, tools, model, history, and remote session; OMP only
orchestrates the spawn, relays progress, authorizes control calls, and settles
the result.

Native agents are unchanged. Every agent without `runtime` frontmatter (or an
`omp` override) stays on the in-process executor with the same lifecycle, tests,
and UI.

## Scope / non-goals (v1 freeze)

This is the v1 contract. A path listed as out of scope is rejected or fails
closed; it is not partially implemented.

**In scope**

- Generic external `TaskRuntime` seam; the native OMP path is unchanged.
- Explicit user-level runtime selection only; a project cannot silently route
  an agent to an executable runtime.
- A thin external agent inside one owning session, with the complete
  agent-facing call surface in that session.
- Correct final identity, admission settlement, cancellation, and cleanup.
- Session-owned registration without leaks and without aborting unrelated
  work.
- Model identity and fail-loud selection, environment allowlist, frame bounds,
  and permissions that fail closed.
- A thin adaptor; core makes no live `agy` claim.

**Out of scope for v1**

- Cross-session external-agent mesh or visibility, or a global
  `MAIN_AGENT_ID` redesign; cross-session access is isolated or rejected.
- Worker-homed external tasks; rejected before launch.
- Cold revival of external agents; unsupported and non-resumable.
- Speculative external launch; rejected or failed closed.
- Full Hub focus or full `AgentRegistry` parity; read-only/optional display
  only.
- Full generic factory transaction semantics beyond no leaks and no aborting
  unrelated work.
- A2A and permissions UI.

## Core vs adaptor

| Concern | Core (`packages/coding-agent`) | Adaptor (separate repo) |
| --- | --- | --- |
| Runtime contract, lifecycle, capability flags | Yes | Implements |
| Runtime selection and fail-closed preflight | Yes | — |
| Agent-control **semantics** (authorization, scope, depth, cycle, audit) | Yes | Calls them |
| Agent-control **transport** (stdio, WebSocket, MCP, HTTP, tool names, JSON schemas) | No | Yes |
| Remote model selector | Opaque pass-through | Applies to its session |
| Remote prompt/tools/history | Never injected | Owned by the remote agent |
| Coding tools (`read`/`write`/`edit`/`bash`/`glob`/`grep`) through control | Never | Must not expose |
| Reference `agy`/ACP runtime | No | Yes (separate repo) |
| A2A | No — extension-only | May implement as another runtime |

**Transport-neutral by construction.** Core defines semantic operations
(`list`, `task`, `send`, `wait`, `cancel`, `status`) and authorizes every
invocation. It defines no remote tool names, prefixes, JSON schemas, MCP
server, stdio framing, or wire protocol. An adaptor decides what the operations
are called and how they travel; it MUST NOT add capabilities or widen the grant
core returns. Hiding or renaming a tool is never authorization.

## Layered tool exposure

- **Core owns authorization.** Every `TaskRuntimeAgentControl` call re-checks
  the live task tree, caller identity, target visibility, depth, and cycle
  rules. Core returns a `grant()` describing the semantic operations and scope
  it currently allows.
- **The adaptor owns naming and carriage.** It maps the operations onto its own
  transport and arbitrary names; no prefix is reserved by core. Names are
  transport-level; core neither reserves nor validates them. `grant()` reports
  the semantic operations and scope core currently allows so an adaptor can
  negotiate/version its own exposure; it is not a wire schema.
- **No coding plane.** The control plane never exposes OMP's coding tools,
  system prompt, skills, rules, context files, MCP servers, or history.

## Agent-control plane (v1, complete)

OMP is not only a UI: main/subagent calls in OMP use task/agent handles and the
IRC bus. Hub is a display layer, not the agent-to-agent transport. A thin
external runtime has neither, so v1 provides a **minimal, separate
agent-control plane** in both directions:

| Semantic operation | Direction | Behavior |
| --- | --- | --- |
| `list` | external → OMP | Agents in the granted task tree only (no arbitrary discovery) |
| `task` | external → OMP | Spawn a **native OMP** agent; reports `spawned` only after the child passes preflight/admission; carries the caller's parentage, absolute depth, and agent ancestry |
| `send` | external → OMP | Message a scoped agent through OMP's IRC bus; a requested `steer`/`aside`/`followUp` mode is honored, else OMP chooses `followUp`/`aside` from the target's state |
| `wait` | external → OMP | Wait on the **caller's own** mailbox for a message from a scoped sender in the same top-level session (bounded timeout, caller lifetime) |
| `cancel` | external → OMP | Kill a scoped descendant under OMP's standard parent-kill label; an optional diagnostic reason is kept in the result |
| `status` | external → OMP | Status/running/activity for a scoped agent |
| `runTurn`, `deliverMessage`, `cancel`, `status`, progress/usage | OMP → external | Handle contract below |

The control-plane `maxDepth` is an absolute task-depth cap
(`AGENT_CONTROL_MAX_DEPTH = 4`): a spawn from an external agent at that depth is
refused, matching the depth the nested dispatch actually uses.

Permissions UI and approval policy are deferred. Defaults fail closed: when no
policy is bound, an operation that cannot be authorized is rejected.

### Registration ownership

Task runtimes are session-owned: each loaded extension runtime keeps its own
registry, exposed on the session's `ToolSession`. Runtimes registered in one
session are invisible to another. Suspending an extension removes its runtimes
from the selectable set but retains them for resume and teardown; explicitly
unloading one disposes that runtime instance immediately; session teardown
disposes every remaining session-owned runtime exactly once. A runtime supplied
by a caller that preloaded the extensions remains caller-owned: suspension
only changes the session's view, and the caller disposes it. A runtime id
already registered by a different owner cannot be replaced; the second
registration fails instead of silently routing work.

## Extension API

```ts
import type { ExtensionAPI, TaskRuntime } from "@oh-my-pi/pi-coding-agent";
import { EXTERNAL_TASK_RUNTIME_DEFAULTS } from "@oh-my-pi/pi-coding-agent";

const runtime: TaskRuntime = {
  id: "my-external",
  label: "My external runner",
  kind: "external",
  capabilities: {
    ...EXTERNAL_TASK_RUNTIME_DEFAULTS,
    streamingProgress: true,
    toolActivity: true,
    cancellation: true,
    usageReporting: "partial",
    modelSelection: "runtime-selector", // opaque string, never the OMP registry
  },
  validateProfile(profile) {
    // Reject bad profile options here; throw to fail loading.
  },
  async preflight(request) {
    // Side-effect-free: binary availability, selector syntax, unsupported flags.
  },
  async spawn(request) {
    // Start the remote session. `request.prompt` is the core-generated task
    // prompt (assignment plus batch context), forwarded exactly as core wrote it.
    // request.host has: emit(event), signal, requestCancel(), agents (control plane).
    return {
      runtimeId: "my-external",
      capabilities: runtime.capabilities,
      status: "running",
      isRunning: true,
      async runTurn(input) {
        return { outcome: "completed", output: "..." };
      },
      async cancel(reason) {},
      async deliverMessage(message, mode) {
        return { outcome: "queued" };
      },
      async dispose() {},
    };
  },
};

export default function (pi: ExtensionAPI) {
  pi.registerTaskRuntime(runtime);
}
```

`pi.unregisterTaskRuntime(id)` removes it. `"omp"` is reserved; external
runtimes must declare `promptOwnership: "remote"`, a non-`omp-registry`
`modelSelection`, and `nativeRevival`/`focusableSession`/`speculativeLaunch`
false. A factory that throws has its runtime registrations rolled back.

A preloaded runtime registry may be shared by more than one session. v1 does
not give each session an independent selectable lifetime over that shared
registry; concurrent suspension by one session while another runs is
unsupported. Give a preloaded runtime a single owner or leave it unsuspended.

### Selecting a runtime

1. `task.agentRuntimeOverrides[agentName]` (profile/runtime name, or
   `{ runtime, model }`)
2. Agent frontmatter `runtime`
3. Default `"omp"`

Unknown names fail preflight; there is no silent fallback. `task.runtimes`
profiles are user-scoped executable configuration:

```yaml
task:
  runtimes:
    my-runner:
      type: my-external
      defaultModel: vendor/model-a   # opaque remote selector
      options: { command: "my-agent", args: ["--serve"] }
  agentRuntimeOverrides:
    remote-worker: { runtime: my-runner, model: vendor/model-b }
```

Executable runtime selection is operator-scoped. `task.runtimes` is
user-scoped: selecting a profile whose setting came from a project layer fails
preflight, and a project-scoped `task.agentRuntimeOverrides` or project agent
`runtime:` frontmatter cannot select an external runtime (an untrusted
checkout must not introduce executable runtimes). User-level
overrides and user agent frontmatter remain accepted. Agent frontmatter may
reference a profile but never declare a command/args inline.

### Model selection

`runtimeModel` precedence: per-call `model` → override model → agent
`runtimeModel` → profile `defaultModel`. The string is passed verbatim; OMP
roles, aliases, fallback chains, pricing, and context windows never apply.
`modelSelection: "none"` rejects every selector with an actionable error.

### Progress, result, usage

`host.emit()` accepts ordered events: `text`, `thinking`, `tool_start`,
`tool_update`, `tool_end`, `stage`, `usage`, `model`, `status`. Core bounds
each field, maps events to `AgentProgress`, and writes `<id>.md` for
`agent://<id>`.

`runTurn` returns exactly one outcome (`completed`, `cancelled`, `failed`),
authoritative final text, optional error/stop reason, usage, request count,
context numbers, and resolved remote model. `usageReporting: "none"` means core
reports no usage rather than a fake zero. Remote USD cost is never estimated
from OMP pricing.

### Fail-closed capabilities

External runtimes reject unless explicitly supported:

- OMP prompts, context files, skills, rules, history, MCP, `yield`: never
  injected; agent frontmatter declaring OMP `tools`, `model`, `thinkingLevel`,
  `prewalk`, or `advisor` fails preflight.
- Structured output: `structuredOutput: "none"` rejects any resolved schema;
  `"post-hoc-parse"` parses/validates the final text.
- Isolation: `isolated: true` fails preflight in this version.
- Plan mode: fails unless `readOnlyEnforcement: "runtime-mode"` **and**
  `task.external.allowInPlanMode` is enabled.
- Eval-defined tools, workpool items, stepped prompts: fail preflight.
- Native revival/focus: unavailable for external agents. Core writes no
  native-revivable `<id>.jsonl`; an external transcript projection is
  read-only and never a revival source.

### Bidirectional behavior

- **OMP → external:** `write agent://<id>` reaches a live handle through
  `deliverMessage`; `write proc://<id>/kill` and `agent_cancel` dispose it.
  Handles default to keep-alive (`keepAlive !== false`) with the session idle
  TTL; `deliverMessage` mode is `followUp` when idle, else `aside`. Direct
  delivery and kill require the caller's top-level session to own the handle;
  cross-session or caller-less delivery fails closed. The adaptor owns
  terminal follow-up result/artifact refresh and must wait for or kill the
  entire remote process group before reporting termination.
- **External → OMP:** `host.agents` provides the scoped semantic operations
  above. Every call is authorized at invocation; scope is the task tree rooted
  at the OMP agent that spawned the external runtime, and every ref in that
  tree carries the same top-level session key. Two SDK sessions that both name
  their root agent `Main` therefore cannot list, status, message, wait on, or
  kill each other's agents. Depth is capped
  (`AGENT_CONTROL_MAX_DEPTH`), a spawned native child inherits the remote
  caller's absolute depth and parent id, and `task` refuses to spawn another
  external runtime or re-enter an agent already in the carried ancestry
  (cycle guard: external → OMP → external).
- **Wait is caller-bound.** `wait` reads only the calling external agent's
  mailbox and accepts only senders in its live task-tree scope, even when
  `from` is omitted; the scope is evaluated at delivery, so newly admitted
  descendants are accepted and removed or cross-session senders are rejected.
  It can never drain a parent's, sibling's, or another session's mail.
- **One lifetime.** The control plane shares the runtime driver's abort
  signal: once `task.maxRuntimeMs` expires or the parent cancels, new control
  calls are refused, in-flight waits abort, admission races are rejected, and a
  handle that arrives from a stalled `spawn()` or whose child admission crosses
  the abort is disposed instead of leaked.
- **Bounded cleanup.** Retirement detaches the registry entry and live handle
  immediately, then bounds `cancel` and `dispose` separately so a stalled
  `cancel()` cannot block the task result or prevent disposal.
- **Follow-up lifecycle.** `task.maxRuntimeMs` bounds the initial spawn turn.
  After a keep-alive handle is retained, parent cancellation still aborts and
  disposes it; follow-up turns are adaptor-owned and are not deadline-bounded
  by core. A completed result earned while the parent cancelled is preserved,
  but a handle is never retained once the lifetime signal is aborted. At
  initial settlement a handle that is already running (a queued follow-up with
  no idle edge) is not reaped, a genuine `idle` status re-arms the TTL, and a
  failed/disposed handle is retired immediately. A delivery receipt reconciles
  the runtime's actual status and cannot overwrite a newer idle or terminal
  edge that arrived while the hand-off was in flight. Accepted deliveries
  suspend the TTL only when they start work (or the runtime reports `running`);
  a handle that is already idle after acceptance keeps or starts the reaper
  instead. The reaper rechecks the live `status`/`isRunning` at expiry, so a runtime that starts work before its receipt resolves is not
  reaped during a slow hand-off, but adaptors should still emit `running`
  promptly. `requestCancel()` after the initial turn settles disposes the
  kept-alive handle, so an idle (even with the TTL disabled) or nonsettling
  runtime cannot strand itself.
- Hub parity is optional. Hub focus is never promised for an external handle;
  an adaptor may expose its own UI while the protocol stays transport-neutral.

## Prompt forwarding

`TaskRuntimeSpawnRequest.prompt` is exactly the task prompt core generates
from the caller's assignment and plain-text batch context. An adaptor performs
exact ACP forwarding of that core-generated task prompt; it is not a
byte-identical copy of the original user input, and it never contains OMP
system prompts, skills, rules, history, context files, or tool schemas.

## Safety rules

- Parent/child and same-task-tree scoping only; no arbitrary agent discovery.
- Depth limit and cycle detection on `agent_task`; external targets rejected.
  A remote-spawned native child carries the remote caller's registry parent,
  absolute depth, agent ancestry, and external-origin flag; its own spawns may
  start only native agents, so `external A → native B → external A` is refused
  at policy resolution rather than only at the gateway check.
- `wait` reads only the caller's own mailbox and filters senders by the live
  task-tree and top-level session scope; a remote agent cannot consume a
  sibling's, parent's, or another session's mail. A parked wait rejects when
  its scope root or caller ref leaves the owning session.
- Direct external follow-up and external kill require the caller's session to
  own the live handle. Cross-session external routing is unsupported and fails
  closed rather than falling back to a registry-wide address.
- Session-bound control object: the grant is created per live external handle,
  not a reusable bearer token across sessions.
- Incoming event payloads are bounded by core; adaptors must bound their own
  transport frames.
- Remote declarations are not security controls. Core authorizes operations;
  it does not trust an adaptor's claim that a tool is "safe".

## A2A and other backends

A2A is out of core. It can be implemented as an extension runtime: no local
workspace contract, no standard remote model selector, and high-level task
states map onto the same handle contract with `workspaceIsolation: "none"`,
`modelSelection: "none"`, and `focusableSession: false`.

## v1 requirement checklist

1. **Hub is display, not transport.** OMP main/subagent calls use task/agent
   handles and the IRC bus; a thin external runtime lacks those surfaces, hence
   the control plane below (and Hub focus is never promised).
2. **Minimal control plane, separate from coding.** `list`, `task`, `send`,
   `wait`, `cancel`, `status` are the full v1 call surface; no OMP coding
   tools, prompt, skills, rules, context, or history cross it.
3. **Not crippled, both directions.** External → OMP operations above; OMP →
   external `runTurn`/`deliverMessage`/`cancel`/`status`/usage. Permissions UI
   may be deferred; defaults fail closed.
4. **Opaque remote model selector.** No OMP ModelRegistry routing for external
   agents.
5. **Feels like task/Hub.** Spawn, progress, follow-up/steer, cancel, result,
   usage, handle/status. The remote prompt differs; never pretend the backend
   is an OMP agent. OMP UI integration is optional; the protocol supports an
   external UI.
6. **Core vs adaptor split.** This PR is generic core only; ACP/`agy` is the
   separate reference repo. A minimal plugin example is above.
7. **A2A is extension-only**, out of core.
8. **Safety.** Task-tree scope, depth limit, cycle detection
   (external → OMP → external), session-bound control object, no arbitrary
   agent discovery by default.
9. **Dependency sequencing.** The adaptor implementation is blocked on this
   contract; docs must not pretend it is already implemented.

## Reference implementation

The ACP/`agy` reference adaptor lives in a separate repository; its link is
provided in the PR description, never in core code or docs. It is built
strictly against this contract (transport mapping only; no new capabilities).
It is **not** part of this core PR and must not be assumed present.

## Dependency sequencing

1. This core PR: contract, registry, selection/preflight, external driver,
   control-plane authorization, tests, docs.
2. Adaptor repo: implement a `TaskRuntime` (ACP stdio, its own MCP/tool mapping)
   and an extension entry point calling `pi.registerTaskRuntime`.
3. Follow-ups: permissions UI, isolation for external runtimes, stepped
   prompts, cold revival if a remote protocol can honestly support it.
