import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/tan slash command", () => {
	it.each([
		["/tan    investigate why prompt cache reuse matters here", "investigate why prompt cache reuse matters here"],
		["/tan   ", ""],
	])("routes the raw suffix of %j to the tan handler", async (input, work) => {
		const h = tuiSlash({ handleTanCommand: vi.fn(async (_work: string, _images?: ImageContent[]) => true) });
		expect(await h.run(input)).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalled();
		expect(h.handleTanCommand).toHaveBeenCalledWith(work, undefined);
	});

	it.each([
		["shows the usage for empty work", "/tan   ", true, "Usage: /tan <work>"],
		["refuses in a host that runs no tans", "/tan write", false, "/tan is not available in this mode."],
	])("%s without sending a prompt", async (_name, input, hosted, message) => {
		const output = vi.fn();
		const runTanCommand = vi.fn(async (_work: string) => {});
		const runtime: SlashCommandRuntime = {
			session: { hasSlashCommand: () => false } as unknown as SlashCommandRuntime["session"],
			sessionManager: SessionManager.inMemory("/tmp"),
			settings: Settings.isolated(),
			cwd: "/tmp",
			output,
			refreshCommands: async () => {},
			reloadPlugins: async () => {},
			runTanCommand: hosted ? runTanCommand : undefined,
		};
		const result = await executeAcpBuiltinSlashCommand(input, runtime);
		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toHaveBeenCalledWith(message);
		expect(runTanCommand).not.toHaveBeenCalled();
	});
});
