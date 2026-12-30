/**
 * Smoke probe: run one trivial codemode script through the real worker host entry (compiled /
 * bundle mode) or the source worker entry, proving the QuickJS/WASM worker loads, admits a job,
 * and returns a value. Catches worker-entry and embedded-wasm regressions that otherwise strand
 * every script at admission in a distribution build. Wired into `omp --smoke-test`.
 */
import { Settings } from "../config/settings";
import type { ToolSession } from "../tools";
import { executeCodemode } from "./runtime";

/** Run a distinctive script value in a minimal isolated session and assert it came back. */
export async function smokeTestCodemodeWorker(): Promise<void> {
	const settings = Settings.isolated();
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getToolByName: () => undefined,
		getToolForEvalBridge: () => undefined,
		getEvalBridgeToolNames: () => [],
		getAdvertisedEvalToolNames: () => [],
		sessionManager: undefined,
	} as unknown as ToolSession;
	const marker = "codemode-smoke-ok-7f3a";
	const result = await executeCodemode({
		toolCallId: "smoke-codemode",
		code: `return ${JSON.stringify(marker)};`,
		session,
	});
	if (result.isError) {
		const text = result.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map(block => block.text)
			.join("\n");
		throw new Error(`codemode worker smoke failed: ${text}`);
	}
	const output = result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
	if (!output.includes(marker)) {
		throw new Error(`codemode worker smoke returned no value: ${output}`);
	}
}
