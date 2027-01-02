/**
 * `!` / `!!` / `$` / `$$` commands that carry a hidden secret value, driven
 * from the composer through InputController, CommandController and a real
 * AgentSession: the local shell gets the real value, nothing kept or sent does.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { printRows } from "../src/ui/print-rows";
import "../src/ui/styles/transcript/exec-run";
import { type ExecRun, ExecRunBlock } from "../src/ui/transcript/exec-run";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { waitFor } from "./helpers/t-coding-agen-34";
import { createInputContext } from "./helpers/tcodingagen16";

const API_SOURCE = "omp-test/hidden-values-local-commands";
const CHIP_VALUE = "synthetic-chip-value-4471";
const RULE_VALUE = "synthetic-rule-value-8823";
const SIGILS = ["!", "!!", "$", "$$"] as const;
type Sigil = (typeof SIGILS)[number];

describe("hidden values in local commands", () => {
	let dir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			unregisterCustomApis(API_SOURCE);
			vi.restoreAllMocks();
			authStorage?.close();
			await dir?.remove();
			session = undefined;
			authStorage = undefined;
			dir = undefined;
		}
	});

	/** `startOn` false leaves the setting unpinned, so a test can switch it off mid-session. */
	async function open(startOn = true) {
		dir = await TempDir.create("omp-hidden-local-");
		const cwd = dir.path();
		await Bun.write(dir.join("secrets.yml"), `- type: plain\n  content: ${RULE_VALUE}\n`);
		registerMockApi(API_SOURCE);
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
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				...(startOn ? { "secrets.enabled": "on" as const } : {}),
				shellPath: "/bin/bash",
			}),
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
				presentExecRun: (run: ExecRun) => {
					runs.push(run);
					return { record: () => {} };
				},
			},
		});
		Object.assign(t.fn, { session: target, viewSession: target, sessionManager: target.sessionManager });
		Object.assign(t.fn.shell, { size: () => ({ columns: 80, rows: 24 }) });
		const commands = new CommandController(t.ctx);
		Object.assign(t.fn, {
			// Every argument is forwarded, as InteractiveMode does.
			handleBashCommand: (...args: Parameters<CommandController["handleBashCommand"]>) =>
				commands.handleBashCommand(...args),
			handlePythonCommand: (...args: Parameters<CommandController["handlePythonCommand"]>) =>
				commands.handlePythonCommand(...args),
		});
		const controller = new InputController(t.ctx);
		controller.setupEditorSubmitHandler();
		const history: string[] = [];
		t.editor.setHistory([], text => history.push(text));

		/** Put `draft` in the composer and press Enter. */
		const submit = async (draft: string | readonly RichTextPart[]) => {
			t.editor.setRichText(draft);
			t.editor.submit();
			await controller.waitForSubmissionDispatches();
		};
		const transcript = () =>
			runs.map(run => {
				run.setExpanded(true);
				return Bun.stripANSI(printRows(() => ExecRunBlock({ run }), 200).join("\n"));
			});
		const records = () =>
			target.messages.filter(message => message.role === "bashExecution" || message.role === "pythonExecution");
		const fact = () => Bun.file(dir!.join("fact.txt"));
		return { ...t, target, model, runs, history, submit, transcript, records, fact };
	}

	/** A command that writes the value to `fact.txt` and also prints it. */
	function command(sigil: Sigil, value: RichTextPart): RichTextPart[] {
		return sigil.startsWith("!")
			? [`${sigil} printf %s "`, value, `" > fact.txt; echo "shown:`, value, `"`]
			: [`${sigil} v = "`, value, `"; _ = open("fact.txt", "w").write(v); print("shown:" + v)`];
	}

	const variants = [
		["session-only chip, secrets on", "on", "chip"],
		["session-only chip, secrets off", "off", "chip"],
		["typed secrets.yml value", "on", "rule"],
	] as const;

	describe.each(variants)("%s", (_label, secrets, kind) => {
		it.each(SIGILS)(
			"%s runs with the real value and keeps it out of everything recorded or sent",
			async sigil => {
				const t = await open(secrets === "on");
				const value = kind === "chip" ? CHIP_VALUE : RULE_VALUE;
				if (kind === "chip") {
					const { n } = await t.target.registerNamedSecret("e-example", value, { ephemeral: true });
					if (secrets === "off") {
						// A chip outlives the setting that minted it: the session stops masking on its own.
						cfgSecretsEnabled.set(t.target.settings, "off");
						await waitFor(() => t.target.obfuscator?.obfuscates() === false);
					}
					await t.submit(command(sigil, { type: "secret", id: "e-example", n, ephemeral: true }));
				} else {
					await t.submit(command(sigil, value).join(""));
				}

				expect(t.fn.showError).not.toHaveBeenCalled();
				expect(await t.fact().text()).toBe(value);

				const records = t.records();
				expect(records).toHaveLength(1);
				expect(records[0]).toMatchObject({
					exitCode: 0,
					excludeFromContext: sigil === "!!" || sigil === "$$",
				});
				expect(records[0]!.output).toContain("shown:");
				expect(JSON.stringify(records)).not.toContain(value);

				const rows = t.transcript();
				expect(rows).toHaveLength(1);
				expect(rows[0]).toContain("shown:");
				expect(rows[0]).not.toContain(value);

				expect(t.history).toHaveLength(1);
				expect(t.history[0]).toContain("fact.txt");
				expect(t.history[0]).not.toContain(value);

				await t.target.prompt("next turn");
				expect(t.model.calls).toHaveLength(1);
				const sent = JSON.stringify(t.model.calls[0]?.context.messages);
				expect(sent).toContain("next turn");
				if (sigil === "!" || sigil === "$") expect(sent).toContain("shown:");
				expect(sent).not.toContain(value);

				await t.target.sessionManager.flush();
				const entries = JSON.stringify(t.target.sessionManager.getEntries());
				expect(entries).toContain("fact.txt");
				expect(entries).not.toContain(value);
				expect(await Bun.file(t.target.sessionFile!).text()).not.toContain(value);
			},
			60_000,
		);
	});

	it.each(SIGILS)(
		"%s with a lock chip that has no value refuses, runs nothing and returns the draft",
		async sigil => {
			const t = await open();
			await t.submit(command(sigil, { type: "secret", id: "e-missing", n: 9, ephemeral: true }));

			expect(t.fn.showError).toHaveBeenCalled();
			expect(await t.fact().exists()).toBe(false);
			expect(t.records()).toEqual([]);
			expect(t.editor.expandedText()).toContain("fact.txt");
		},
		60_000,
	);

	it.each(SIGILS)(
		"%s with a placeholder nothing can restore refuses, runs nothing and returns the draft",
		async sigil => {
			const t = await open();
			await t.submit(command(sigil, "$$APIKEY_ZZZZZZZZZZZZ:L$$").join(""));

			expect(t.fn.showError).toHaveBeenCalled();
			expect(await t.fact().exists()).toBe(false);
			expect(t.records()).toEqual([]);
			expect(t.editor.expandedText()).toContain("fact.txt");
		},
		60_000,
	);

	it.each([
		["!echo $$ a@b", "echo $$ a@b", /^\d+ a@b\r?\n$/],
		["!!echo $$ a@b", "echo $$ a@b", /^\d+ a@b\r?\n$/],
		['$ print("$$ a@b")', 'print("$$ a@b")', /^\$\$ a@b\n$/],
		['$$ print("$$ a@b")', 'print("$$ a@b")', /^\$\$ a@b\n$/],
	])(
		"leaves %s, which hides nothing, byte for byte",
		async (draft, executed, output) => {
			const t = await open();
			await t.submit(draft);

			expect(t.fn.showError).not.toHaveBeenCalled();
			const [record] = t.records();
			expect(record?.role === "bashExecution" ? record.command : record?.code).toBe(executed);
			expect(record?.output).toMatch(output);
			expect(t.history).toEqual([draft]);
		},
		60_000,
	);
});
