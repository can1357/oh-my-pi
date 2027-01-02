/**
 * `!` / `$` output that is cut (column cap, head and tail windows) or arrives in
 * pieces must not leave part of a hidden secret value anywhere it is shown,
 * kept or sent.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { OutputSink, type OutputSummary } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { printRows } from "../src/ui/print-rows";
import "../src/ui/styles/transcript/exec-run";
import { ExecRun, ExecRunBlock } from "../src/ui/transcript/exec-run";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInputContext } from "./helpers/tcodingagen16";

const API_SOURCE = "omp-test/hidden-values-truncation";
const RULE_VALUE = "synthetic-rule-value-8823-abcdefghijklmnop";
const FRAGMENT = 6;

/** The longest piece (6+ characters) of the hidden value found in `text`. */
function fragmentIn(text: string): string | undefined {
	for (let length = RULE_VALUE.length; length >= FRAGMENT; length--) {
		for (let start = 0; start + length <= RULE_VALUE.length; start++) {
			const piece = RULE_VALUE.slice(start, start + length);
			if (text.includes(piece)) return piece;
		}
	}
	return undefined;
}

// Small limits; each case turns on only the cut it is about.
const COLUMN_CAP = { "tools.outputMaxColumns": 256 } as const;
const WINDOWS = {
	"tools.outputMaxColumns": 0,
	"tools.artifactSpillThreshold": 2,
	"tools.artifactHeadBytes": 1,
	"tools.artifactTailBytes": 1,
} as const;

/** Shell and Python spellings of the same output. `v` holds the value, so the command never spells a piece of it. */
const bash = (body: string) => `! pad() { printf "%\${2}s" "" | tr " " "$1"; }; v="${RULE_VALUE}"; ${body}`;
const python = (body: string) => `$ import time; v = "${RULE_VALUE}"; ${body}`;
const BASH_FILLER = `for i in $(seq 100); do pad f 60; echo; done`;
const PYTHON_FILLER = `print(("f" * 60 + "\\n") * 100, end="")`;

const cases = [
	{
		name: "bash, value straddling the column cap",
		settings: COLUMN_CAP,
		draft: bash(`pad x 233; printf %s "$v"; pad y 300; echo`),
		cut: true,
		spills: true,
	},
	{
		name: "python, value straddling the column cap",
		settings: COLUMN_CAP,
		draft: python(`print("x" * 233 + v + "y" * 300)`),
		cut: true,
		spills: false,
	},
	{
		name: "bash, value straddling the head window edge",
		settings: WINDOWS,
		draft: bash(`pad h 1004; printf %s "$v"; pad y 50; echo; ${BASH_FILLER}`),
		cut: true,
		spills: true,
	},
	{
		name: "python, value straddling the head window edge",
		settings: WINDOWS,
		draft: python(`print("h" * 1004 + v + "y" * 50); ${PYTHON_FILLER}`),
		cut: true,
		spills: false,
	},
	{
		name: "bash, value straddling the tail window edge",
		settings: WINDOWS,
		draft: bash(`${BASH_FILLER}; pad t 300; printf %s "$v"; pad y 1002`),
		cut: true,
		spills: true,
	},
	{
		name: "python, value straddling the tail window edge",
		settings: WINDOWS,
		draft: python(`${PYTHON_FILLER}; print("t" * 300 + v + "y" * 1002, end="")`),
		cut: true,
		spills: false,
	},
	{
		name: "bash, value split across two stream chunks",
		settings: {},
		draft: bash(`printf 'got:%s' "\${v:0:20}"; sleep 0.5; printf '%s\\n' "\${v:20}"`),
		cut: false,
		spills: false,
	},
	{
		name: "python, value split across two stream chunks",
		settings: {},
		draft: python(`print("got:" + v[:20], end="", flush=True); time.sleep(0.5); print(v[20:])`),
		cut: false,
		spills: false,
	},
];

describe("hidden values only a lookbehind identifies", () => {
	it.each([
		["in one chunk without a newline", "(?<=password: )\\S+", [`password: ${RULE_VALUE}`]],
		["split in the middle of its line", "(?<=password: )\\S+", ["password: ", `${RULE_VALUE}\ndone\n`]],
		["on the line after its label", "(?<=Key:\\n)\\S+", ["Key:\n", `${RULE_VALUE}\n`]],
	])("masks a value %s", async (_name, content, chunks) => {
		const obfuscator = new SecretObfuscator([{ type: "regex", content }]);
		let live = "";
		const sink = new OutputSink({
			sanitizeOutput: text => obfuscator.obfuscate(text),
			sanitizeHoldback: (text, from) => obfuscator.streamPrefixEnd(text, from),
			onChunk: chunk => {
				live += chunk;
			},
		});
		for (const chunk of chunks) sink.push(chunk);
		const { output } = await sink.dump();

		const masked = obfuscator.obfuscate(chunks.join(""));
		expect(fragmentIn(masked)).toBeUndefined();
		expect(output).toBe(masked);
		expect(live).toBe(masked);
	});
});

describe("hidden values in cut or split local command output", () => {
	let dir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			unregisterCustomApis(API_SOURCE);
			vi.restoreAllMocks();
			resetSettingsForTest();
			authStorage?.close();
			await dir?.remove();
			session = undefined;
			authStorage = undefined;
			dir = undefined;
		}
	});

	/** Runs `draft` from the composer and returns every place its output went. */
	async function run(draft: string, limits: Partial<Record<keyof typeof WINDOWS, number>>) {
		dir = await TempDir.create("omp-hidden-cut-");
		const cwd = dir.path();
		await Bun.write(dir.join("secrets.yml"), `- type: plain\n  content: ${RULE_VALUE}\n`);
		registerMockApi(API_SOURCE);
		// The bash and Python executors read the output limits from the process settings, as in the app.
		resetSettingsForTest();
		const settings = await Settings.init({
			inMemory: true,
			cwd,
			agentDir: cwd,
			overrides: {
				"compaction.enabled": false,
				"retry.enabled": false,
				"secrets.enabled": "on",
				shellPath: "/bin/bash",
				...limits,
			},
		});
		const model = createMockModel({ handler: { content: ["ok"] } });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(model.provider, "mock-api-key");
		const registry = new ModelRegistry(authStorage, dir.join("models.yml"));
		vi.spyOn(registry, "find").mockReturnValue(model);
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(registry, "getAll").mockReturnValue([model]);
		const created = await sdk.createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.create(cwd, dir.join("sessions")),
			authStorage,
			modelRegistry: registry,
			settings,
			model,
			toolNames: [],
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
		});
		const target = created.session;
		session = target;

		const runs: ExecRun[] = [];
		const t = createInputContext({
			ctx: {
				settings: target.settings,
				statusLine: { refreshVcs: () => {} },
				presentExecRun: (execRun: ExecRun) => {
					runs.push(execRun);
					return { record: () => {} };
				},
			},
		});
		Object.assign(t.fn, { session: target, viewSession: target, sessionManager: target.sessionManager });
		Object.assign(t.fn.shell, { size: () => ({ columns: 80, rows: 24 }) });
		const commands = new CommandController(t.ctx);
		Object.assign(t.fn, {
			handleBashCommand: (...args: Parameters<CommandController["handleBashCommand"]>) =>
				commands.handleBashCommand(...args),
			handlePythonCommand: (...args: Parameters<CommandController["handlePythonCommand"]>) =>
				commands.handlePythonCommand(...args),
		});
		const controller = new InputController(t.ctx);
		controller.setupEditorSubmitHandler();

		const live = vi.spyOn(ExecRun.prototype, "appendOutput");
		const executeBash = vi.spyOn(target, "executeBash");
		const executePython = vi.spyOn(target, "executePython");

		t.editor.setRichText(draft);
		t.editor.submit();
		await controller.waitForSubmissionDispatches();
		expect(t.fn.showError).not.toHaveBeenCalled();

		const execution = executeBash.mock.results[0] ?? executePython.mock.results[0];
		const result = await (execution!.value as Promise<OutputSummary>);
		const { output } = result;
		const chunks = live.mock.calls.map(call => call[0]);
		const rows = runs.map(execRun => {
			execRun.setExpanded(true);
			return Bun.stripANSI(printRows(() => ExecRunBlock({ run: execRun }), 200).join("\n"));
		});
		const records = target.messages.filter(
			message => message.role === "bashExecution" || message.role === "pythonExecution",
		);
		expect(records).toHaveLength(1);

		await target.prompt("next turn");
		await target.sessionManager.flush();

		const artifactsDir = target.sessionManager.getArtifactsDir()!;
		let entries: Dirent[] = [];
		try {
			entries = await fs.readdir(artifactsDir, { withFileTypes: true, recursive: true });
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		// Spill files are under the session's `local/` directory.
		const artifacts = await Promise.all(
			entries.filter(entry => entry.isFile()).map(entry => Bun.file(path.join(entry.parentPath, entry.name)).text()),
		);

		return {
			output,
			wasCut: result.truncated || output.includes("…"),
			artifacts,
			surfaces: {
				chunk: chunks.join(""),
				row: rows.join("\n"),
				result: output,
				message: `${JSON.stringify(records)}\n${await Bun.file(target.sessionFile!).text()}`,
				context: JSON.stringify(model.calls[0]?.context.messages),
				artifact: artifacts.join("\n"),
			},
		};
	}

	it.each(cases)(
		"$name leaves no piece of it",
		async ({ draft, settings, cut, spills }) => {
			const { surfaces, wasCut, artifacts } = await run(draft, settings);

			const leaks = Object.entries(surfaces).flatMap(([surface, text]) => {
				const piece = fragmentIn(text);
				return piece ? [`${surface} holds "${piece}"`] : [];
			});
			expect(leaks).toEqual([]);
			// The case really cut the output, and a `!` cut left a spill file to check.
			expect(wasCut).toBe(cut);
			expect(artifacts.length > 0).toBe(spills);
		},
		60_000,
	);

	it("cuts output with nothing hidden at the column cap as usual", async () => {
		const banner = `${"x".repeat(233)}public-banner-text-0000${"y".repeat(300)}`;
		const { output, artifacts } = await run(`! printf '%s\\n' "${banner}"`, COLUMN_CAP);

		expect(output).toBe(`${banner.slice(0, 253)}…\n`);
		expect(artifacts).toEqual([`${banner}\n`]);
	}, 60_000);
});
