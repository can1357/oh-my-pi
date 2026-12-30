import { describe, expect, it } from "bun:test";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const VISUALS_MARKERS = ["```mermaid", "```svg", "charts it underneath"];
const INLINE_REFERENCE_MARKER = "Inline references:";

describe("visuals guidance in the system prompt", () => {
	it("is offered to the top-level TUI session only, not to RPC or subagent sessions", async () => {
		await using kit = new LeanSessionKit("omp-sdk-visuals-prompt-");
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

	it("renders a print run's prompt without the TUI-only template branches; the TUI and RPC keep theirs", async () => {
		await using kit = new LeanSessionKit("omp-sdk-print-chrome-");
		// One marker per TUI-only branch the default template gates, so its wording can change freely.
		const systemPromptTemplate = [
			"Branches:",
			"{% if interactiveChrome %}branch:chrome{% endif %}",
			"{% if personality %}branch:personality{% endif %}",
			"{% if renderMermaid or renderSvg or renderEmbeds or autoGraph %}branch:visuals{% endif %}",
			"{% if reactions %}branch:reactions{% endif %}",
		].join("\n");
		const branchesFor = async (options: Partial<CreateAgentSessionOptions>) => {
			const session = await kit.start({ agentDir: kit.dir.join("agent"), systemPromptTemplate, ...options });
			const prompt = session.systemPrompt.join("\n");
			return ["chrome", "personality", "visuals", "reactions"].filter(branch => prompt.includes(`branch:${branch}`));
		};
		expect(await branchesFor({ hasUI: true, tuiTranscript: true })).toEqual([
			"chrome",
			"personality",
			"visuals",
			"reactions",
		]);
		expect(await branchesFor({ printMode: true })).toEqual([]);

		// An RPC client renders replies itself: it keeps the formatting line and personality.
		const rpc = await branchesFor({ hasUI: true });
		expect(rpc).toContain("chrome");
		expect(rpc).toContain("personality");
	});

	it("only advertises inline attachment references to reader-facing sessions", async () => {
		await using kit = new LeanSessionKit("omp-sdk-inline-references-");
		const promptFor = async (options: Partial<CreateAgentSessionOptions>) =>
			(await kit.start({ agentDir: kit.dir.join("agent"), ...options })).systemPrompt.join("\n");

		expect(await promptFor({ hasUI: true, tuiTranscript: true })).toContain(INLINE_REFERENCE_MARKER);
		expect(await promptFor({ hasUI: true })).toContain(INLINE_REFERENCE_MARKER);
		expect(await promptFor({ printMode: true })).not.toContain(INLINE_REFERENCE_MARKER);
		expect(await promptFor({ taskDepth: 1, inlineReferences: false })).not.toContain(INLINE_REFERENCE_MARKER);
		expect(await promptFor({ taskDepth: 1, inlineReferences: true })).toContain(INLINE_REFERENCE_MARKER);
		const customSystemPrompt = "Use short answers.";
		const printed = await promptFor({ customSystemPrompt, printMode: true });
		expect(printed).not.toContain("Inline tags");
		expect(printed).toContain("Pass `$$SEC");
		expect(await promptFor({ customSystemPrompt, hasUI: true })).toContain("Inline tags");
	});
});
