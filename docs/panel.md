# Panels

Use `/panel` to ask two to four read-only agents for independent responses. The current session model combines their results into one answer. Each member and the final synthesis can incur charges. The lineup preview shows the selected models, not a price estimate.

In the interactive TUI, try a one-off lineup without saving a role:

```text
/panel lineup answer Which cache design fits this project?
/panel lineup plan Add cache invalidation on reload.
```

Choose the members and review the resolved lineup before you confirm. To cancel a running panel, press Escape or Ctrl+C. If any members finished, the TUI asks whether to use their results. Check the Agent Hub for member transcripts. The completion status reports member usage before synthesis.

## Save a role

Add `panel` to `~/.omp/agent/config.yml`. Replace the example selectors with models available to your account.

```yaml
panel:
  defaultRole: comparison
  roles:
    comparison:
      strategy: independent
      members:
        - model: [openai/gpt-5.4, openai/gpt-5-mini]
          thinking: high
        - model: anthropic/claude-sonnet-4-5
    design:
      strategy: personas
      minFamilies: 2
      members:
        - model: "@plan"
          fallbacks: [openai/gpt-5.4]
          persona: implementer
        - model: anthropic/claude-sonnet-4-5
          persona: operations
  personas:
    operations:
      label: Operations
      modes: [plan]
      instructions: Identify rollout risks and propose rollback steps.
      tools: workspace-read
```

```text
/panel answer Which cache design fits this project?
/panel plan @design Add cache invalidation on reload.
```

`@design` selects a panel role. Without `@role`, the command uses `defaultRole`. If you omit both, the TUI opens a role picker. Other clients require an explicit role in that case.

- `independent` gives each member the same assignment. Each member must use a distinct, known model family. Omit `persona`.
- `personas` requires a `persona` for each member and allows repeated families. Optional `minFamilies` sets a minimum from one to the member count. Both strategies reject unknown families when you set this minimum. It cannot relax the `independent` rule.
- `model` accepts a selector, an ordinary model role such as `"@plan"`, or a list in priority order. Alternatively, use one selector plus `fallbacks`. The first match wins. The panel checks authentication and family requirements before dispatch. Candidates do not retry failed calls.
- Use `thinking` for a member's effort level. Omit it to use the selected route's default. Do not append an effort suffix to `model` or use `inherit`.

The built-in personas `analyst`, `implementer`, and `reviewer` support both `answer` and `plan`. A custom persona with the same ID overrides the built-in persona. Supply a label, instructions, at least one mode, and a tool profile. `workspace-read` permits `read`, `grep`, and `glob`. `none` disables workspace access. In the TUI, use `/panel personas` to edit custom personas and select **Save personas** to persist changes.

## Confirm outside the TUI

For ACP, RPC, and text commands, send `/panel answer` or `/panel plan` with the request as usual. The command returns the lineup and a confirmation hash without running any models. Print mode exits with a nonzero status until you confirm.

Review the lineup, then repeat the command with `--confirm` and the full `sha256:…` value from the preview:

```text
/panel --confirm <lineup-hash> plan @design Add cache invalidation on reload.
```

A changed lineup hash requires another confirmation. The hash covers the resolved routes, effort levels, persona IDs, and diversity policy. It does not cover request text or persona instructions. Outside the TUI, cancellation skips partial synthesis. The lineup builder and persona editor require the TUI.

Project settings in `.omp/config.yml` can change roles and personas, including which providers receive the request and workspace data. Review project settings before you confirm. `task.perCallModel` controls model choices in task and eval calls. It does not restrict panel roles. The SDK's `runPanel` does not ask for confirmation. SDK clients can call `preparePanelRun` and pass the reviewed `plan` to `runPanel`.
