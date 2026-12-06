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

	it("leaves every TUI-only section out of a print run's prompt, keeping them in the TUI and RPC", async () => {
		await using kit = new LeanSessionKit("@omp-sdk-print-chrome-");
		const promptFor = async (options: Partial<CreateAgentSessionOptions>) =>
			(await kit.start({ agentDir: kit.dir.join("agent"), ...options })).systemPrompt.join("\n");
		const chrome = [...VISUALS_MARKERS, "paint a background", "\\textcolor", "react to the user", "# Personality"];
		const tui = await promptFor({ hasUI: true, tuiTranscript: true });
		for (const marker of chrome) expect(tui).toContain(marker);

		const print = await promptFor({ printMode: true });
		for (const marker of chrome) expect(print).not.toContain(marker);
		// Engineering, tool policy, workflow and delivery rules stay.
		for (const section of ["# Engineering", "⁂ Tool Policy", "⁂ Workflow", "⁂ Delivery"]) {
			expect(print).toContain(section);
		}

		// An RPC client renders replies itself: it keeps the formatting line and personality.
		const rpc = await promptFor({ hasUI: true });
		for (const marker of ["\\textcolor", "# Personality"]) expect(rpc).toContain(marker);
	});
});
