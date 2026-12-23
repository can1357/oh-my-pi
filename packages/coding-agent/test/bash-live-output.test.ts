import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";

const managers: AsyncJobManager[] = [];
afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose();
});

function liveBash(asyncJobManager?: AsyncJobManager) {
	const chunks: string[] = [];
	const session = {
		cwd: os.tmpdir(),
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: Settings.isolated(),
		asyncJobManager,
		getClientBridge: () => ({
			capabilities: {},
			openToolOutput: () => (chunk: string) => chunks.push(chunk),
		}),
	} as unknown as ToolSession;
	return { chunks, tool: new BashTool(session) };
}

const COMMAND = `echo '{"a":"first"}' | jq -r .a; echo second`;

describe("bash live output for a client", () => {
	it.each([
		["run in the call", false],
		["run as a managed job", true],
	])("streams the embedded shell's output once when %s", async (_name, managed) => {
		let manager: AsyncJobManager | undefined;
		if (managed) {
			manager = new AsyncJobManager({});
			managers.push(manager);
		}
		const { chunks, tool } = liveBash(manager);
		await tool.execute("call-1", { command: COMMAND });
		expect(chunks.join("").replaceAll("\r\n", "\n")).toBe("first\nsecond\n");
	});

	it("streams color the model-facing result does not carry", async () => {
		const { chunks, tool } = liveBash();
		const result = await tool.execute("call-3", { command: "printf '\\033[32mgreen\\033[0m\\n'" });
		expect(chunks.join("")).toContain("\x1b[32mgreen\x1b[0m");
		expect(JSON.stringify(result.content)).not.toContain("\\u001b");
	});

	it("never streams raw chunks of a run whose output is redacted", async () => {
		const { chunks, tool } = liveBash();
		const context = {
			toolSecrets: {
				sanitizeText: (text: string) => text.replaceAll("second", "[redacted]"),
				transformResult: (result: unknown) => result,
			},
		} as unknown as AgentToolContext;
		const result = await tool.execute("call-2", { command: COMMAND }, undefined, undefined, context);
		expect(JSON.stringify(result.content)).toContain("[redacted]");
		expect(chunks).toEqual([]);
	});
});
