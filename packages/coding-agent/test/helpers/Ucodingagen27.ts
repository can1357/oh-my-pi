import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import {
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type HindsightConfig, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { setTerminalHeadless, TempDir } from "@oh-my-pi/pi-utils";

export function toolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionId: () => null,
		settings: Settings.isolated(),
		...overrides,
	};
}

export function resultText(result: AgentToolResult<unknown>): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

export function profileSession(cwd: string): ToolSession {
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated({ "edit.mode": "hashline", readLineNumbers: true }),
	});
}

interface ProfileFixture {
	name: string;
	input: string;
	summary: string;
	symbol: string;
	rawMarker: string;
	edit: { row: number; before: string; replacement: string; tail: string | RegExp };
}

export function testProfileReads({ name, input, summary, symbol, rawMarker, edit }: ProfileFixture): void {
	describe(`read tool ${name}`, () => {
		it("summarizes a profile unless raw or ranged text is requested", async () => {
			using tmp = TempDir.createSync("omp-profile-");
			const file = Bun.file(path.join(tmp.path(), name));
			await file.write(input);
			const session = profileSession(tmp.path());
			const tool = new ReadTool(session);
			const read = async (suffix = "") => resultText(await tool.execute("read", { path: `${name}${suffix}` }));
			const rendered = await read();
			expect(rendered).toStartWith(summary);
			expect(rendered).toContain(symbol);
			expect(rendered).not.toContain(rawMarker);
			expect(rendered).not.toMatch(/#[0-9A-F]{4}\]|^\d+\|/m);
			expect(await read(":raw")).toContain(rawMarker);

			const range = await read(`:${edit.row}-${edit.row}`);
			expect(range).toContain(`${edit.row}:${edit.before}`);
			expect(range).not.toContain(summary);
			const tail = await read(":-3");
			if (typeof edit.tail === "string") expect(tail).toContain(edit.tail);
			else expect(tail).toMatch(edit.tail);
			const tag = /^\[[^#]+#([0-9A-F]{4})\]/.exec(range)?.[1];
			await new EditTool(session).execute("edit", {
				input: `[${name}#${tag}]\nPUT ${edit.row}.=${edit.row}:\n+${edit.replacement}\n`,
			});
			expect((await file.text()).split("\n")[edit.row - 1]).toBe(edit.replacement);
		});

		it("falls back to plain text when the profile cannot be parsed", async () => {
			using tmp = TempDir.createSync("omp-profile-");
			await Bun.write(path.join(tmp.path(), name), "these are just notes\n");
			const result = await new ReadTool(profileSession(tmp.path())).execute("read", { path: name });
			expect(resultText(result)).toContain("these are just notes");
		});
	});
}

export function hindsightConfig(overrides: Partial<HindsightConfig> = {}): HindsightConfig {
	return {
		...loadHindsightConfig(Settings.isolated()),
		hindsightApiUrl: "http://localhost:8888",
		hindsightApiToken: null,
		autoRecall: false,
		autoRetain: true,
		retainMode: "full-session",
		retainEveryNTurns: 1,
		retainOverlapTurns: 0,
		retainContext: "omp",
		...overrides,
	};
}

export async function writeSessionFile(temp: TempDir, id: string): Promise<string> {
	const file = temp.join(`${id}.jsonl`);
	const timestamp = new Date().toISOString();
	await Bun.write(
		file,
		[
			{ type: "session", id, cwd: temp.path(), timestamp },
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp,
				message: { role: "assistant", content: "prior work" },
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n") + "\n",
	);
	return file;
}

export async function resumeThroughCli(
	temp: TempDir,
	target?: string,
	selectSession?: NonNullable<Parameters<typeof runRootCommand>[2]>["selectSession"],
	options: {
		/** Replaces the leading `--resume [target]`. */
		leading?: string[];
		/** Appended after `--print`. */
		extraArgs?: string[];
		createForeignSessionStore?: NonNullable<Parameters<typeof runRootCommand>[2]>["createForeignSessionStore"];
	} = {},
) {
	// --print does not leave terminal appearance listeners installed in the test runner.
	const raw = [
		...(options.leading ?? ["--resume", ...(target ? [target] : [])]),
		"--print",
		...(options.extraArgs ?? []),
	];
	const parsed = parseArgs([...raw, "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"]);
	parsed.sessionDir = temp.path();
	const auth = await AuthStorage.create(temp.join("auth.db"));
	const exitCodes: number[] = [];
	const exited = new Error("process.exit called");
	let stdout = "";
	let stderr = "";
	const output = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		stdout += Buffer.from(chunk).toString();
		return true;
	});
	const errors = vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr += Buffer.from(chunk).toString();
		return true;
	});
	const exit = vi.spyOn(process, "exit").mockImplementation(code => {
		exitCodes.push(Number(code ?? 0));
		throw exited;
	});
	let thrown: unknown;
	try {
		await runRootCommand(parsed, raw, {
			discoverAuthStorage: async () => auth,
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			selectSession,
			createForeignSessionStore: options.createForeignSessionStore,
		});
	} catch (error) {
		if (error !== exited) thrown = error;
	} finally {
		exit.mockRestore();
		errors.mockRestore();
		output.mockRestore();
		clearOmpExtensionCliRoots();
		auth.close();
	}
	if (thrown === undefined && exitCodes.length === 0) throw new Error("launch neither exited nor threw");
	return { exitCodes, stdout, stderr, thrown };
}

export function captureTerminalWrites() {
	const writes: string[] = [];
	const prevHeadless = setTerminalHeadless(false);
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	const output = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
		return true;
	});
	return {
		writes,
		restore() {
			output.mockRestore();
			if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
			else Reflect.deleteProperty(process.stdout, "isTTY");
			setTerminalHeadless(prevHeadless);
		},
	};
}

export function disableStartupChrome(settings: Settings): void {
	cfgStartupCheckUpdate.override(settings, false);
	cfgStartupChangelogMode.override(settings, "hidden");
	cfgStartupSetupWizard.override(settings, false);
	cfgStartupShowSplash.override(settings, false);
	cfgMarketplaceAutoUpdate.override(settings, "off");
}
