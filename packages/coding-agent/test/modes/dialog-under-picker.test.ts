/**
 * A picker opened while an extension's dialog waits for its answer. The picker used to take the composer's place
 * and drop the dialog unanswered, so the turn's next approval queued behind a dialog no longer on screen.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { type } from "@oh-my-pi/omptype";
import { UiNode } from "@oh-my-pi/pi-tui";
import { nativeShell } from "../helpers/native-shell";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";

const APPROVAL = "Allow tool: deploy";
const ESCAPE = "\x1b[27u";

describe("a picker opened over a waiting dialog", () => {
	let h: ModeHarness;
	let ui: ExtensionUIContext | undefined;
	/** What the first tool call asks the user; the turn goes on to `deploy` without waiting for it. */
	let ask: (ui: ExtensionUIContext) => void;
	let answers: unknown[];
	let deployed: number;

	beforeEach(async () => {
		answers = [];
		deployed = 0;
		const model = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", name: "hooked", arguments: {} },
						{ type: "toolCall", name: "deploy", arguments: {} },
					],
				},
				{ content: ["All done."] },
			],
		});
		h = await createModeHarness({
			agent: {
				streamFn: model.stream,
				getApiKey: () => "test-key",
				getToolContext: toolCall =>
					({
						hasUI: true,
						ui,
						toolCall,
						settings: h.session.settings,
						abort: () => {},
					}) as unknown as AgentToolContext,
			},
			session: ({ dir, modelRegistry, sessionManager }) => ({
				extensionRunner: new ExtensionRunner([], new ExtensionRuntime(), dir, sessionManager, modelRegistry),
			}),
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			setToolUIContext: context => {
				ui = context;
			},
			terminal: { columns: 120, rows: 40 },
		});
		cfgToolsApprovalMode.override(h.session.settings, "always-ask");
		await h.mode.init({ suppressWelcomeIntro: true });
		const tool = (name: string, approval: "read" | "exec", run: () => void): AgentTool => {
			const definition: AgentTool = {
				name,
				label: name,
				description: name,
				parameters: type({}),
				approval,
				execute: async () => {
					run();
					return { content: [{ type: "text", text: "ok" }] };
				},
			};
			return new ExtensionToolWrapper(definition, h.session.extensionRunner!) as unknown as AgentTool;
		};
		h.session.agent.setTools([
			tool("hooked", "read", () => ask(ui!)),
			tool("deploy", "exec", () => {
				deployed++;
			}),
		]);
	});

	afterEach(async () => {
		setSystemTime();
		await h.dispose();
	});

	/** Show `dialog` from the first tool call, its answer kept in `answers`. */
	const collect = (dialog: Promise<unknown>): void => void dialog.then(answer => answers.push(answer));
	/** Past the moment an approval ignores Enter after it opens; the clock stays there until the test ends. */
	const passApprovalGuard = (): void => {
		setSystemTime(Date.now() + 60_000);
	};
	const screen = (): string => h.term.screen().join("\n");
	const onScreen = (text: string) => h.term.waitFor(() => screen().includes(text));
	/** Ask for a picker with `open`; resolves once it took the composer's place or the user was told why not. */
	const askForPicker = async (open: () => void): Promise<void> => {
		const mounted = vi.spyOn(h.mode, "showEditorAreaDialog");
		const told = vi.spyOn(h.mode, "showStatus");
		open();
		await h.term.waitFor(() => mounted.mock.calls.length + told.mock.calls.length > 0);
		await h.term.settle();
	};

	it.each([
		["input", "enter", (u: ExtensionUIContext) => u.input("Release name")],
		["editor", "ctrl+q", (u: ExtensionUIContext) => u.editor("Release name")],
	] as const)(
		"the debug menu's key leaves an open %s dialog, and the approval after it shows",
		async (_kind, submit, open) => {
			ask = u => collect(open(u));
			const turn = h.session.prompt("Ship it");
			await onScreen("Release name");

			await askForPicker(() => h.term.press("ctrl+shift+d"));
			expect(screen()).toContain("Release name");
			expect(answers).toEqual([]);

			h.term.type("v2");
			h.term.press(submit);
			await onScreen(APPROVAL);
			expect(answers).toEqual(["v2"]);
			expect(deployed).toBe(0);
			passApprovalGuard();
			h.term.press("enter");
			await turn;
			expect(deployed).toBe(1);
		},
	);

	it("the debug menu's key leaves an ask's answer editor, so the ask can still be answered", async () => {
		ask = u => collect(u.askDialog!([{ id: "db", question: "Which database?", options: [{ label: "Postgres" }] }]));
		const turn = h.session.prompt("Ship it");
		await onScreen("Which database?");
		h.term.press("down");
		h.term.press("enter");
		await h.term.waitFor(() => h.mode.editorAreaDialogOpen());

		h.term.type("sqlite");
		await onScreen("sqlite");

		await askForPicker(() => h.term.press("ctrl+shift+d"));
		expect(screen()).toContain("sqlite");
		expect(answers).toEqual([]);

		h.term.press("enter");
		await h.term.waitFor(() => !h.mode.editorAreaDialogOpen());
		h.term.press("enter");
		await onScreen(APPROVAL);
		expect(answers).toMatchObject([{ kind: "submit", results: [{ id: "db", customInput: "sqlite" }] }]);
		passApprovalGuard();
		h.term.press("enter");
		await turn;
		expect(deployed).toBe(1);
	});

	it("an extension's live call starts over its custom view, but not over its open dialog", async () => {
		vi.spyOn(LiveSessionController.prototype, "start").mockResolvedValue();
		vi.spyOn(LiveSessionController.prototype, "stop").mockResolvedValue();
		vi.spyOn(LiveSessionController.prototype, "sdpAnswer", "get").mockReturnValue("v=0 answer");

		const answer = ui!.input("Release name");
		await onScreen("Release name");
		await expect(h.mode.startRemoteLive({ sdpOffer: "v=0 offer" })).rejects.toThrow();
		await h.term.settle();
		expect(screen()).toContain("Release name");
		h.term.type("v2");
		h.term.press("enter");
		expect(await answer).toBe("v2");

		let paired: (phone: string) => void = () => {};
		const pairing = ui!.custom<string>((_ui, _theme, _keys, done) => {
			paired = done;
			return new UiNode("text", { text: "Pairing code 1234" });
		});
		await onScreen("Pairing code 1234");
		const live = await h.mode.startRemoteLive({ sdpOffer: "v=0 offer" });
		expect(live.sdpAnswer).toBe("v=0 answer");
		paired("phone");
		expect(await pairing).toBe("phone");
		await live.stop();
	});

	it("a custom view waits for the open dialog and the ones queued behind it, then shows", async () => {
		collect(ui!.input("Release name"));
		collect(ui!.confirm("Tag the release?", "It is public."));
		let pair: (phone: string) => void = () => {};
		collect(
			ui!.custom<string>((_ui, _theme, _keys, done) => {
				pair = done;
				return new UiNode("text", { text: "Pairing code 1234" });
			}),
		);
		await onScreen("Release name");
		await h.term.settle();
		expect(screen()).toContain("Release name");
		expect(screen()).not.toContain("Pairing code 1234");

		h.term.type("v2");
		h.term.press("enter");
		await onScreen("Tag the release?");
		await h.term.settle();
		expect(screen()).not.toContain("Pairing code 1234");
		h.term.press("escape");
		await onScreen("Pairing code 1234");
		expect(answers).toEqual(["v2", false]);

		pair("phone");
		await h.term.waitFor(() => answers.length > 2);
		expect(answers).toEqual(["v2", false, "phone"]);
		expect(h.mode.editorAreaDialogOpen()).toBe(false);
	});

	it("a custom view waiting for a dialog also waits for the dialog the extension asks next", async () => {
		const asked = (async () => [await ui!.input("Release name"), await ui!.input("Release notes")])();
		collect(
			ui!.custom<string>((_ui, _theme, _keys, done) => ({
				render: () => ["Pairing code 1234"],
				handleInput: done,
			})),
		);
		await onScreen("Release name");
		h.term.type("v2");
		h.term.press("enter");
		await onScreen("Release notes");
		h.term.type("fixes");
		h.term.press("enter");
		expect(await asked).toEqual(["v2", "fixes"]);

		await onScreen("Pairing code 1234");
		h.term.type("q");
		await h.term.waitFor(() => answers.length > 0);
		expect(answers).toEqual(["q"]);
	});

	it("a custom view aborted while it waits rejects at once and never shows; the dialog stays", async () => {
		collect(ui!.input("Release name"));
		collect(ui!.confirm("Tag the release?", "It is public."));
		await onScreen("Release name");
		const abort = new AbortController();
		const dispose = vi.fn();
		const view = ui!.custom<void>(() => ({ render: () => ["Pairing code 1234"], dispose }), {
			signal: abort.signal,
		});
		await h.term.settle();
		abort.abort(new Error("phone gone"));
		await expect(view).rejects.toThrow("phone gone");
		await h.term.settle();
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(screen()).toContain("Release name");
		expect(answers).toEqual([]);

		h.term.type("v2");
		h.term.press("enter");
		await onScreen("Tag the release?");
		h.term.press("escape");
		await h.term.waitFor(() => answers.length > 1);
		await h.term.settle();
		expect(answers).toEqual(["v2", false]);
		expect(screen()).not.toContain("Pairing code 1234");
		expect(h.mode.editorAreaDialogOpen()).toBe(false);
	});

	it.each(["/effort", "/tree", "/login anthropic", "/mcp add", "/live"])(
		"in Tern, %s sent from the composer leaves the dialog and the ones queued behind it in order",
		async command => {
			ask = u => {
				collect(u.select("Which channel?", ["stable", "beta"]));
				collect(u.confirm("Tag the release?", "It is public."));
			};
			await h.mode.shell.stop();
			await using tern = await nativeShell(h.mode.shell);
			void h.mode.getUserInput();
			const document = (): string => {
				tern.surface();
				return JSON.stringify([...tern.tern.docs.values()].map(doc => [...doc.nodes.values()]));
			};
			const shows = (text: string) => h.term.waitFor(() => document().includes(text));
			const turn = h.session.prompt("Ship it");
			await shows("Which channel?");

			// A click on the composer folded under the dialog gives it the keys.
			tern.send({ ev: "focus", sf: tern.sf, id: tern.node("editor", "input").id });
			tern.type(command);
			await askForPicker(() => tern.type("\r"));
			expect(document()).toContain("Which channel?");
			expect(answers).toEqual([]);

			tern.send({ ev: "focus", sf: tern.sf, id: tern.node("list", "list").id });
			tern.type("\r");
			await shows("Tag the release?");
			await h.term.waitFor(() => answers.length > 0);
			expect(answers).toEqual(["stable"]);
			tern.type(ESCAPE);
			await shows("omp.approval");
			await h.term.waitFor(() => answers.length > 1);
			// Each dialog settled once, in the order asked, and neither answer approved the call.
			expect(answers).toEqual(["stable", false]);
			expect(deployed).toBe(0);
			passApprovalGuard();
			tern.type("\r");
			await turn;
			expect(deployed).toBe(1);
			expect(answers).toHaveLength(2);
		},
	);
});
