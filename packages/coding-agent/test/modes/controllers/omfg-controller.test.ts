import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { clearCache, readDirEntries } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../../helpers/ucodingagen14";

type RunEphemeralTurn = (args: {
	promptText: string;
	signal?: AbortSignal;
}) => Promise<{ replyText: string; assistantMessage: AssistantMessage }>;

const dirs: TempDir[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	clearCache();
	for (const dir of dirs.splice(0)) await dir.remove();
});

/** Replies with a valid generated `ts-no-any` rule. */
const replyRule: RunEphemeralTurn = async () => ({
	replyText: JSON.stringify({
		name: "ts-no-any",
		description: "No any in TS edits",
		condition: ": any",
		scope: ["tool:edit(*.ts)", "tool:write(*.ts)"],
		body: "Use `unknown` instead.",
	}),
	assistantMessage: assistantMessage([{ type: "text", text: "done" }]),
});

function createHarness(runEphemeralTurn: RunEphemeralTurn, hasModel = true) {
	const dir = TempDir.createSync("@omfg-controller-");
	dirs.push(dir);
	const projectDir = dir.join("project");
	const registered = Promise.withResolvers<void>();
	const ttsrAddRule = vi.fn((_rule: Rule) => {
		registered.resolve();
		return true;
	});
	const shell = new Shell();
	const ctx = {
		shell,
		session: {
			model: hasModel ? { provider: "anthropic", id: "claude-sonnet-4-5" } : undefined,
			runEphemeralTurn,
			messages: [
				assistantMessage([
					{
						type: "toolCall",
						id: "call-1",
						name: "edit",
						arguments: { path: "src/example.ts", content: "const value: any = input;" },
					},
				]),
			],
			agent: { state: { tools: [] } },
			ruleJudge: () => undefined,
			ttsrManager: { addRule: ttsrAddRule },
		},
		sessionManager: { getCwd: () => projectDir },
		settings: { getAgentDir: () => dir.join("agent") },
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookInput: vi.fn(async () => undefined),
		showHookSelector: vi.fn(async () => "This project (.omp/rules)"),
		showHookConfirm: vi.fn(async () => true),
	} as unknown as InteractiveModeContext;
	return { ctx, shell, rulesDir: path.join(projectDir, ".omp", "rules"), ttsrAddRule, registered: registered.promise };
}

describe("OmfgController", () => {
	it("guards empty complaints and missing models before model calls", async () => {
		const run = vi.fn<RunEphemeralTurn>();
		const empty = createHarness(run);
		await new OmfgController(empty.ctx).start("   ");
		expect(empty.ctx.showStatus).toHaveBeenCalledWith("Usage: /omfg <complaint>");

		const noModel = createHarness(run, false);
		await new OmfgController(noModel.ctx).start("anything");
		expect(noModel.ctx.showError).toHaveBeenCalledWith("No active model available for /omfg.");
		expect(run).not.toHaveBeenCalled();
	});

	it("clears the panel and aborts the inner request on Escape", async () => {
		let signal: AbortSignal | undefined;
		const harness = createHarness(async args => {
			signal = args.signal;
			return Promise.withResolvers<never>().promise;
		});
		const controller = new OmfgController(harness.ctx);
		await controller.start("stop this");

		expect(harness.shell.dock.slot("omfg").occupied()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(harness.shell.dock.slot("omfg").occupied()).toBe(false);
		expect(signal?.aborted).toBe(true);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(await Bun.file(path.join(harness.rulesDir, "ts-no-any.md")).exists()).toBe(false);
	});

	it("saves and registers the rule, dismisses the panel, and invalidates the discovery cache", async () => {
		const harness = createHarness(replyRule);
		// Warm the discovery cache with the pre-save (absent) snapshot rule rediscovery would read.
		expect(await readDirEntries(harness.rulesDir)).toHaveLength(0);
		const controller = new OmfgController(harness.ctx);

		await controller.start("stop using any");
		await harness.registered;

		expect(harness.shell.dock.slot("omfg").occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(harness.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("ts-no-any.md"));
		expect(await Bun.file(path.join(harness.rulesDir, "ts-no-any.md")).exists()).toBe(true);
		// A stale empty snapshot would make `replaceTtsrRules` evict the freshly registered rule.
		expect((await readDirEntries(harness.rulesDir)).map(entry => entry.name)).toContain("ts-no-any.md");
	});
});
