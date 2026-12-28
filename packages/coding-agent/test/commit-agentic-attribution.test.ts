import { afterEach, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runCommitAgentSession } from "@oh-my-pi/pi-coding-agent/commit/agentic/agent";
import type { CommitAgentState } from "@oh-my-pi/pi-coding-agent/commit/agentic/state";
import * as tools from "@oh-my-pi/pi-coding-agent/commit/agentic/tools";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";

afterEach(() => vi.restoreAllMocks());

it("attributes generated messages to the agent and completes the proposal before teardown", async () => {
	const prompts: (PromptOptions | undefined)[] = [];
	const events: string[] = [];
	let state: CommitAgentState;
	const session = {
		prompt: async (_text: string, options?: PromptOptions) => {
			prompts.push(options);
			if (prompts.length === 4) {
				state.proposal = {
					analysis: { type: "fix", scope: "commit", details: [], issueRefs: [] },
					summary: "complete prior to teardown",
					warnings: [],
				};
			}
		},
		subscribe: () => () => {},
		dispose: async () => void events.push("dispose"),
	};
	vi.spyOn(sdk, "createAgentSession").mockResolvedValue({ session } as unknown as sdk.CreateAgentSessionResult);
	vi.spyOn(tools, "createCommitTools").mockImplementation(options => {
		state = options.state;
		return [];
	});
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled model");

	await runCommitAgentSession({
		cwd: "/tmp",
		model,
		settings: Settings.isolated(),
		modelRegistry: {} as never,
		authStorage: {} as never,
		changelogTargets: [],
		requireChangelog: false,
		onComplete: state => void events.push(state.proposal?.summary ?? "missing proposal"),
	});

	expect(prompts).toHaveLength(4);
	for (const options of prompts) expect(options).toMatchObject({ attribution: "agent", expandPromptTemplates: false });
	expect(events).toEqual(["complete prior to teardown", "dispose"]);
});
