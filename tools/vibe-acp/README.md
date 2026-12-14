# `vibe-acp` — native OMP provider on the official Mistral Vibe agent

This directory holds an **opt-in, local** extension that registers one OMP
provider, `mistral-vibe-acp`, whose inference runs inside the official
`vibe-acp` child process over ACP. OMP keeps the tool loop: Vibe's MCP calls
are brokered back into OMP tools, so read/write/edit/bash/search semantics stay
OMP-side. The official child owns authentication, model memory and request
attribution; nothing here constructs request headers or reads a credential.

Related: [`../vibe-acp-orchestrator`](../vibe-acp-orchestrator) is a separate
extension that exposes the one-shot `delegate_to_vibe` tool (a bounded
sub-agent run) instead of a model provider.

## Selecting the child

`packages/ai/src/providers/vibe-acp/host.ts` spawns:

1. `$OMP_VIBE_ACP_AGENT` when set (an absolute path, or a command on `PATH`);
2. otherwise the `vibe-acp` executable on `PATH`.

Set the variable in the wrapper or profile that loads this extension; it is a
launcher path, never a credential:

```sh
# host-local wrapper, not part of this repository
export OMP_VIBE_ACP_AGENT="${OMP_VIBE_ACP_AGENT:-$HOME/.local/bin/vibe-acp-secondary}"
```

A launcher script is the right place for host-specific policy (which key slot
the child receives, its `VIBE_HOME`, proxies to scrub, logging). Keep that file
outside the repository and out of commits.

## Loading it

```sh
omp --extension /path/to/oh-my-pi/tools/vibe-acp/extension.ts \
    --config /path/to/fallback-overlay.yml
```

The extension registers a single model:

| field    | value                                       |
| -------- | ------------------------------------------- |
| provider | `mistral-vibe-acp`                          |
| model    | `deepseek-v4-1-flash-1017`                  |
| api      | `mistral-vibe-acp` (native ACP transport)   |
| thinking | effort ladder `low`, `high`, `xhigh`, `max` |

`apiKey` is the literal string `OMP_VIBE_NATIVE_CLIENT`: a routing marker that
keeps OMP from resolving a credential for the provider. It is not a secret and
never reaches a request.

## Fallback chain (host-local config)

A wrapper can point a role's retry chain at the provider. This lives in the
host's own `--config` overlay, not in this repository:

```yaml
# fallback-overlay.yml — example ids, adapt to the models you have
retry:
   fallbackChains:
      amr/deepseek-v4.1-flash:
         - mistral-vibe-acp/deepseek-v4-1-flash-1017:max
         - commandcode/deepseek/deepseek-v4.1-flash:max
         - opencode-go/deepseek-v4.1-flash:max
      mistral-vibe-acp/*:
         - commandcode/deepseek/deepseek-v4.1-flash:max
         - opencode-go/deepseek-v4.1-flash:max
```

Once an `amr` request fails, OMP retries the same turn on the official Vibe
child; a failure there falls through to the remaining hops. The chain never
falls back to plain `mistral` inference: the child is the identity, so a
different Mistral route would break attribution rather than continue the turn.

## Tool boundary

- Vibe receives one MCP server whose tools are OMP's `omp_*` bridge; its actual
  `<server>_<tool>` call parks the step, and OMP executes the tool and returns
  the result on the next stream call.
- Vibe-native file, shell, fetch, search and subagent tools are refused without
  failing the turn, so the model can retry through the bridge. ACP's read-only
  `skill` loader is the only native tool permitted.
- Vibe cannot take a prompt mid-turn (`steerLiveTurn: false`): a turn with a
  parked tool is cancelled and resumed, and tool-result images travel inline in
  the MCP reply (`mcpImages: true`) instead of a follow-up prompt.
- Aborting the caller aborts the ACP session and tears down the owned process
  tree; an unknown stop reason is an error, not a silent `end_turn`.

## Tests

```sh
bun test packages/ai/test/vibe-acp-host.test.ts
```

The suite covers model selection, the tool bridge, refused native tools,
commands, error mapping, loopback framing and process teardown against an
isolated fake `vibe-acp`.
