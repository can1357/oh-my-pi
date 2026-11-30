import { describe, expect, it } from "bun:test";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const VISUALS_MARKERS = ["```mermaid", "```svg", "charts it underneath"];

describe("visuals guidance in the system prompt", () => {
	it("is offered to the top-level TUI session only, not to RPC or subagent sessions", async () => {
		await using kit = new LeanSessionKit("@omp-sdk-visuals-prompt-");
		const promptFor = async (options: Partial<CreateAgentSessionOptions>) =>
			(await kit.start({ agentDir: kit.dir.join("agent"), ...options })).systemPrompt.join("\n");
		const tui = await promptFor({ hasUI: true, tuiTranscript: true });
		for (const marker of VISUALS_MARKERS) expect(tui).toContain(marker);

		// rpc-ui: a UI for dialogs, but replies are read by the client as text.
		for (const options of [{ hasUI: true }, { hasUI: true, tuiTranscript: true, taskDepth: 1 }]) {
			const prompt = await promptFor(options);
			for (const marker of VISUALS_MARKERS) expect(prompt).not.toContain(marker);
		}
	});
});
