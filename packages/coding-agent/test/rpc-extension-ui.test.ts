import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	ExtensionAskDialogQuestion,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAX_RPC_FRAME_BYTES } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import {
	type PendingExtensionRequest,
	type RpcExtensionUIResponse,
	requestRpcApproval,
	requestRpcAskDialog,
	requestRpcDialog,
	requestRpcFormDialog,
	requestRpcInput,
	requestRpcSelect,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

/** In-process dialog plumbing: the pending map, the emitted frames, and a way to answer one. */
function dialogHarness() {
	const pendingRequests = new Map<string, PendingExtensionRequest>();
	const output = vi.fn<(frame: object) => void>();
	const frame = (index = 0) => output.mock.calls[index]?.[0] as Frame;
	return {
		pendingRequests,
		output,
		frame,
		/** Normalized like the wire: `undefined` fields dropped. */
		wire: (index = 0) => JSON.parse(JSON.stringify(frame(index))),
		respond(payload: object, index = 0) {
			const id = frame(index).id as string;
			pendingRequests.get(id)!.resolve({
				type: "extension_ui_response",
				id,
				...payload,
			} as RpcExtensionUIResponse);
		},
	};
}

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts");
const SRC = path.resolve(import.meta.dir, "../src");

/** Spawns `args` headless and isolated under `temp`, marked as a test runtime so it never reaches the OS keychain. */
function spawnChild(temp: TempDir, args: string[], timeout = 20_000) {
	return Bun.spawn([process.execPath, ...args], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			PI_TEST_RUNTIME: "1",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout,
	});
}

/** Spawns an offline SDK runtime with the given inline `extensions` and `runRpcMode` options source. */
async function spawnRuntime(temp: TempDir, extensions: string, rpcOptions = "") {
	const fixturePath = temp.join("runtime.ts");
	await Bun.write(
		fixturePath,
		`
import { createAgentSession, Settings } from ${JSON.stringify(path.join(SRC, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(SRC, "modes/rpc/rpc-mode.ts"))};
globalThis.fetch = async () => { throw new Error("Offline UI fixture refuses network"); };
let extensionState;
const { session } = await createAgentSession({
  cwd: process.cwd(),
  toolNames: [],
  enableMCP: false,
  enableLsp: false,
  disableExtensionDiscovery: true,
  settings: Settings.isolated({ "compaction.enabled": false }),
  extensions: [${extensions}],
});
await runRpcMode(session${rpcOptions ? `, ${rpcOptions}` : ""});
`,
	);
	return spawnChild(temp, [fixturePath]);
}

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

async function sendFrame(child: Child, frame: object): Promise<void> {
	child.stdin.write(`${JSON.stringify(frame)}\n`);
	await child.stdin.flush();
}

/**
 * Request/response client over a spawned RPC child. Extension UI requests are answered by
 * `onUiRequest` (no answer when it returns undefined); `request` resolves the frame of
 * `resultType` carrying the request's id, or rejects with stderr once stdout ends.
 */
function rpcClient(child: Child, onUiRequest: (frame: Frame) => object | undefined) {
	const stderr = new Response(child.stderr).text();
	const waiters = new Map<string, PromiseWithResolvers<Frame>>();
	const frames: Frame[] = [];
	const reader = (async () => {
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			frames.push(frame);
			if (frame.type === "extension_ui_request") {
				const reply = onUiRequest(frame);
				if (reply)
					await sendFrame(child, {
						type: "extension_ui_response",
						id: frame.id,
						...reply,
					});
			}
			waiters.get(`${frame.type}:${frame.id}`)?.resolve(frame);
		}
		const error = new Error(`RPC child stdout ended: ${await stderr}`);
		for (const waiter of waiters.values()) waiter.reject(error);
	})();
	return {
		frames,
		request(frame: Frame & { id: string }, resultType = "response"): Promise<Frame> {
			const waiter = Promise.withResolvers<Frame>();
			waiters.set(`${resultType}:${frame.id}`, waiter);
			void sendFrame(child, frame);
			return waiter.promise;
		},
		async close() {
			child.stdin.end();
			child.kill();
			await child.exited;
			await reader;
		},
	};
}

describe("RPC extension UI over a live process", () => {
	it("keeps extension dialogs headless while tool selections round-trip", async () => {
		await using temp = await TempDir.create("rpc-headless-tool-ui-");
		const child = await spawnRuntime(
			temp,
			`pi => {
    pi.on("session_start", async (_event, ctx) => {
      const confirmed = await ctx.ui.confirm("Extension confirm", "Must not reach the host");
      ctx.ui.notify("Extension notification");
      extensionState = { hasUI: ctx.hasUI, confirmed };
    });
  }`,
			`{
  headless: true,
  setToolUIContext(ui, hasUI) {
    void ui.select("Tool choice", ["Keep", "Deploy"]).then(selected => {
      ui.notify(JSON.stringify({ toolHasUI: hasUI, selected, extension: extensionState }));
    });
  },
}`,
		);
		const stderr = new Response(child.stderr).text();
		const requests: Frame[] = [];
		let result: unknown;
		try {
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (!isRecord(frame) || frame.type !== "extension_ui_request") continue;
				requests.push(frame);
				if (frame.method === "select") {
					await sendFrame(child, {
						type: "extension_ui_response",
						id: frame.id,
						value: "Deploy",
					});
				} else if (frame.method === "notify") {
					result = JSON.parse(String(frame.message));
					break;
				} else {
					throw new Error(`Unexpected extension UI: ${JSON.stringify(frame)}`);
				}
			}
		} finally {
			child.stdin.end();
			await child.exited;
		}
		expect(result, await stderr).toEqual({
			toolHasUI: true,
			selected: "Deploy",
			extension: { hasUI: false, confirmed: false },
		});
		expect(requests.map(frame => frame.method)).toEqual(["select", "notify"]);
		expect(requests[0]).toMatchObject({
			title: "Tool choice",
			options: ["Keep", "Deploy"],
		});
	}, 30_000);

	/** An RPC runtime whose extension awaits a form in `session_start` and has a `/probe` command. */
	const startupDialogRuntime = (temp: TempDir) =>
		spawnRuntime(
			temp,
			`pi => {
    pi.registerCommand("probe", {
      // A command's context is built per call, so it sees whether set_ask_dialog took effect.
      handler: async (_args, ctx) => ctx.ui.notify("askDialog:" + typeof ctx.ui.askDialog),
    });
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(JSON.stringify((await ctx.ui.formDialog("<form><input name='trust'></form>"))?.data));
    });
  }`,
		);

	it("answers a dialog session_start awaits, running commands sent meanwhile only after startup, in order", async () => {
		await using temp = await TempDir.create("rpc-startup-dialog-");
		const child = await startupDialogRuntime(temp);
		const stderr = new Response(child.stderr).text();
		const seen: string[] = [];
		let formId: unknown;
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			if (frame.type === "extension_ui_request" && frame.method === "form") {
				formId = frame.id;
				// Held until startup finishes; set_ask_dialog is served during startup independently of forms.
				for (const id of ["s1", "s2"]) child.stdin.write(`${JSON.stringify({ id, type: "get_state" })}\n`);
				child.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "/probe" })}\n`);
				child.stdin.write(`${JSON.stringify({ id: "s3", type: "get_state" })}\n`);
				await sendFrame(child, {
					id: "ask",
					type: "set_ask_dialog",
					enabled: true,
				});
			} else if (frame.type === "response" && frame.id === "ask") {
				seen.push("ask");
				await sendFrame(child, {
					type: "extension_ui_response",
					id: formId,
					data: { trust: "yes" },
				});
			} else if (frame.type === "extension_ui_request" && frame.method === "notify") {
				seen.push(String(frame.message));
			} else if (frame.type === "response" && typeof frame.id === "string" && /^(s\d|p)$/.test(frame.id)) {
				seen.push(`${frame.id}:${frame.success}`);
				// Drain stdout to its end: closing the reader early would break the child's output pipe.
				if (frame.id === "s3") child.stdin.end();
			}
		}
		await child.exited;
		// The probe's own frames race the later state responses; every other frame's order is fixed.
		expect(
			seen.filter(entry => entry !== "p:true" && entry !== "askDialog:function"),
			await stderr,
		).toEqual(["ask", '{"trust":"yes"}', "s1:true", "s2:true", "s3:true"]);
		expect(seen).toContain("askDialog:function");
	}, 30_000);

	it("rejects a dialog session_start awaits when stdin closes, so the process still exits", async () => {
		await using temp = await TempDir.create("rpc-startup-dialog-eof-");
		const child = await startupDialogRuntime(temp);
		const stderr = new Response(child.stderr).text();
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (isRecord(frame) && frame.type === "extension_ui_request" && frame.method === "form") child.stdin.end();
		}
		const exitCode = await child.exited;
		expect({ exitCode, signal: child.signalCode }, await stderr).toEqual({
			exitCode: 0,
			signal: null,
		});
	}, 30_000);

	it("rejects secret login input, completes ordinary OAuth input, and logs the stored account out", async () => {
		await using temp = await TempDir.create("rpc-login-");
		const extensionPath = temp.join("login.mjs");
		await Bun.write(
			extensionPath,
			`
export default function(pi) {
  globalThis.fetch = async () => { throw new Error("Offline login fixture refuses network"); };
  // rpc-alias is a second login for rpc-ordinary's credentials, like openai-codex-device.
  for (const [id, secret, storeCredentialsAs] of [["rpc-secret", true], ["rpc-ordinary", false], ["rpc-alias", false, "rpc-ordinary"]]) {
    pi.registerProvider(id, {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"], contextWindow: 4096, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      oauth: {
        name: id,
        storeCredentialsAs,
        login: async callbacks => {
          callbacks.onAuth({ url: "https://example.invalid/authorize" });
          return callbacks.onPrompt({ message: id, ...(secret ? { secret: true } : {}) });
        }
      }
    });
  }
}
`,
		);
		const child = spawnChild(temp, [
			CLI,
			"--trusted-extension",
			extensionPath,
			"--mode",
			"rpc",
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		]);
		const inputTitles: string[] = [];
		const rpc = rpcClient(child, frame => {
			if (frame.method !== "input") return undefined;
			inputTitles.push(String(frame.title));
			return { value: crypto.randomUUID() };
		});
		const providers = (...expected: Array<[string, boolean]>) => ({
			data: {
				providers: expect.arrayContaining(
					expected.map(([id, authenticated]) => expect.objectContaining({ id, authenticated })),
				),
			},
		});
		try {
			expect(
				await rpc.request({
					type: "login",
					providerId: "rpc-secret",
					id: "secret",
				}),
			).toMatchObject({
				command: "login",
				success: false,
				error: expect.stringContaining("requires secret input"),
			});
			expect(
				await rpc.request({
					type: "login",
					providerId: "rpc-ordinary",
					id: "ordinary",
				}),
			).toMatchObject({
				command: "login",
				success: true,
			});
			expect(inputTitles).toEqual(["rpc-ordinary"]);
			// The alias stores under rpc-ordinary, so it is authenticated by the same credential.
			expect(await rpc.request({ type: "get_login_providers", id: "loggedIn" })).toMatchObject(
				providers(["rpc-ordinary", true], ["rpc-alias", true]),
			);
			const accounts = await rpc.request({
				type: "get_logout_accounts",
				providerId: "rpc-alias",
				id: "accounts",
			});
			// Read before matching: Bun's toMatchObject strips fields matched by objectContaining.
			const credentialId = ((accounts.data as Frame).accounts as Frame[])[0]!.credentialId;
			expect(accounts).toMatchObject({
				success: true,
				data: {
					accounts: [expect.objectContaining({ provider: "rpc-ordinary", active: true })],
				},
			});
			expect(
				await rpc.request({
					type: "logout",
					providerId: "rpc-alias",
					credentialId,
					id: "logout",
				}),
			).toEqual({
				id: "logout",
				type: "response",
				command: "logout",
				success: true,
				data: {},
			});
			expect(
				await rpc.request({
					type: "logout",
					providerId: "rpc-ordinary",
					credentialId,
					id: "stale",
				}),
			).toMatchObject({
				success: false,
				error: expect.stringContaining("is not stored for rpc-ordinary"),
			});
			// Without a provider the credential store would list every provider's accounts.
			expect(await rpc.request({ type: "get_logout_accounts", id: "noProvider" })).toMatchObject({ success: false });
			expect(await rpc.request({ type: "get_login_providers", id: "providers" })).toMatchObject({
				success: true,
				...providers(["rpc-secret", false], ["rpc-ordinary", false], ["rpc-alias", false]),
			});
		} finally {
			await rpc.close();
		}
	}, 30_000);

	it.skipIf(process.platform === "win32")(
		"reports why Antigravity CLI cannot log in over RPC",
		async () => {
			await using temp = await TempDir.create("rpc-agy-login-");
			const agy = temp.join("agy");
			const clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
			const url = `https://accounts.google.com/o/oauth2/auth?client_id=${clientId}`;
			await Bun.write(agy, `#!/bin/sh\nprintf '%s\\n' '${url}'\nread -r code\n`);
			await fs.chmod(agy, 0o700);
			const envFile = temp.join("agy.env");
			await Bun.write(envFile, `PI_AGY_PATH=${agy}\n`);
			const child = spawnChild(temp, [
				`--env-file=${envFile}`,
				CLI,
				"--mode",
				"rpc",
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
				"--no-session",
				"--no-tools",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
			]);
			const uiMethods: string[] = [];
			const rpc = rpcClient(child, frame => {
				if (frame.method !== "input" && frame.method !== "open_url") return undefined;
				uiMethods.push(frame.method);
				if (frame.method === "input") return uiMethods.length === 1 ? { value: "yes" } : { cancelled: true };
				return undefined;
			});
			try {
				expect(await rpc.request({ type: "login", providerId: "antigravity-cli", id: "login" })).toMatchObject({
					command: "login",
					success: false,
					error: expect.stringMatching(/requires secret input.*Use the terminal UI to log in/),
				});
				expect(uiMethods).toEqual(["input", "open_url"]);
			} finally {
				await rpc.close();
			}
		},
		30_000,
	);

	it("submits the ask tool's whole form without opt-in, independently of extension ask dialogs", async () => {
		await using temp = await TempDir.create("rpc-ask-dialog-");
		const extensionPath = temp.join("scripted-ask.ts");
		// Scripted model: a user message ending in ask arguments as JSON becomes an ask call; a tool result ends the turn.
		await Bun.write(
			extensionPath,
			`
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
export default function (pi) {
	pi.registerProvider("scripted", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "scripted-key",
		api: "scripted-ask",
		models: [{ id: "ask", name: "Scripted ask", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
		streamSimple: (model, context) => {
			const stream = createAssistantMessageEventStream();
			const last = context.messages.findLast(entry => entry.role === "user" || entry.role === "toolResult");
			const text = last?.role === "user" ? last.content.map(part => part.text ?? "").join("") : "";
			const argsAt = text.indexOf('{"html"');
			const message = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(), content: [{ type: "text", text: "done" }], stopReason: "stop",
			};
			stream.push({ type: "start", partial: message });
			if (argsAt >= 0) {
				const toolCall = { type: "toolCall", id: "ask-" + context.messages.length, name: "ask", arguments: JSON.parse(text.slice(argsAt)) };
				message.content = [toolCall];
				message.stopReason = "toolUse";
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			}
			stream.push({ type: "done", reason: message.stopReason, message });
			return stream;
		},
	});
}
`,
		);
		const child = spawnChild(
			temp,
			[CLI, "--trusted-extension", extensionPath, "--mode", "rpc-ui", "--no-session"],
			30_000,
		);
		const rpc = rpcClient(child, frame => {
			if (frame.method === "select") return { value: "Postgres" };
			if (frame.method === "ask") return { cancelled: true };
			if (frame.method === "form") return { data: { db: "pg" } };
			return undefined;
		});
		const html =
			'<form><p>Which database?</p><label><input type="radio" name="db" value="pg"> Postgres</label><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>';
		const message = JSON.stringify({ html });
		try {
			// The provider exists only once the extension loads, so select it over RPC.
			expect(
				await rpc.request({
					type: "set_model",
					id: "model",
					provider: "scripted",
					modelId: "ask",
				}),
			).toMatchObject({ success: true });
			await rpc.request({ type: "prompt", id: "default-form", message }, "prompt_result");
			expect(
				await rpc.request({
					type: "set_ask_dialog",
					id: "opt-in",
					enabled: true,
				}),
			).toEqual({
				id: "opt-in",
				type: "response",
				command: "set_ask_dialog",
				success: true,
				data: { enabled: true },
			});
			await rpc.request({ type: "prompt", id: "dialog", message }, "prompt_result");
		} finally {
			await rpc.close();
		}
		const uiRequests = rpc.frames.filter(
			frame => frame.type === "extension_ui_request" && ["select", "ask", "form"].includes(String(frame.method)),
		);
		expect(uiRequests.map(frame => frame.method)).toEqual(["form", "form"]);
		expect(uiRequests).toEqual([expect.objectContaining({ html }), expect.objectContaining({ html })]);
		const answered = expect.objectContaining({
			details: {
				answers: [{ name: "db", question: "Which database?", answer: "Postgres" }],
			},
		});
		expect(
			rpc.frames.filter(frame => frame.type === "tool_execution_end" && frame.toolName === "ask").map(f => f.result),
		).toEqual([answered, answered]);
	}, 60_000);

	it("marks tool-approval select requests with approval and toolCallId matching the session journal", async () => {
		await using temp = await TempDir.create("@rpc-approval-select-");
		const sessionDir = temp.join("sessions");
		const extensionPath = temp.join("scripted-approval.ts");
		await Bun.write(
			extensionPath,
			`
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
export default function (pi) {
	pi.registerCommand("pick", {
		handler: async (_args, ctx) => {
			const choice = await ctx.ui.select("Ordinary choice", ["Alpha", "Beta"]);
			ctx.ui.notify("picked:" + String(choice));
		},
	});
	pi.registerProvider("scripted", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "scripted-key",
		api: "scripted-approval",
		models: [{ id: "writer", name: "Scripted writer", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
		streamSimple: (model, context) => {
			const stream = createAssistantMessageEventStream();
			const last = context.messages.findLast(entry => entry.role === "user" || entry.role === "toolResult");
			const text = last?.role === "user" ? last.content.map(part => part.text ?? "").join("") : "";
			const match = /write:([^:\\s]+):([^:\\s]+):([^\\n]+)/.exec(text);
			const message = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(), content: [{ type: "text", text: "done" }], stopReason: "stop",
			};
			stream.push({ type: "start", partial: message });
			if (match) {
				const [, toolCallId, filePath, content] = match;
				const toolCall = { type: "toolCall", id: toolCallId, name: "write", arguments: { path: filePath, content } };
				message.content = [toolCall];
				message.stopReason = "toolUse";
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			}
			stream.push({ type: "done", reason: message.stopReason, message });
			return stream;
		},
	});
}
`,
		);
		const child = spawnChild(
			temp,
			[
				CLI,
				"--trusted-extension",
				extensionPath,
				"--mode",
				"rpc",
				"--approval-mode",
				"always-ask",
				"--session-dir",
				sessionDir,
			],
			30_000,
		);
		const selectFrames: Frame[] = [];
		const rpc = rpcClient(child, frame => {
			if (frame.method !== "select") return undefined;
			selectFrames.push(frame);
			if (frame.title === "Ordinary choice") return { value: "Alpha" };
			const options = Array.isArray(frame.options) ? (frame.options as string[]) : [];
			const approveLabel = options.find(option => option === "Approve" || option === "Approve Once");
			return { value: frame.toolCallId === "call-approve-1" ? (approveLabel ?? "Approve") : "Deny" };
		});
		let sessionFile = "";
		try {
			expect(
				await rpc.request({
					type: "set_model",
					id: "model",
					provider: "scripted",
					modelId: "writer",
				}),
			).toMatchObject({ success: true });
			const state = await rpc.request({ type: "get_state", id: "state" });
			sessionFile = String((state.data as Frame).sessionFile);
			await rpc.request({ type: "prompt", id: "ordinary", message: "/pick" }, "prompt_result");
			await rpc.request(
				{ type: "prompt", id: "approve", message: "write:call-approve-1:approved.txt:allowed" },
				"prompt_result",
			);
			await rpc.request(
				{ type: "prompt", id: "deny", message: "write:call-deny-2:denied.txt:blocked" },
				"prompt_result",
			);
		} finally {
			await rpc.close();
		}

		expect(
			selectFrames.map(frame => ({
				method: frame.method,
				title: frame.title,
				approval: frame.approval,
				toolCallId: frame.toolCallId,
			})),
		).toEqual([
			{ method: "select", title: "Ordinary choice", approval: undefined, toolCallId: undefined },
			{
				method: "select",
				title: expect.stringContaining("Allow tool: write"),
				approval: true,
				toolCallId: "call-approve-1",
			},
			{
				method: "select",
				title: expect.stringContaining("Allow tool: write"),
				approval: true,
				toolCallId: "call-deny-2",
			},
		]);
		// Ordinary select omits approval and toolCallId keys on the wire.
		expect(selectFrames[0]).toMatchObject({ method: "select", title: "Ordinary choice", options: ["Alpha", "Beta"] });
		expect(Object.hasOwn(selectFrames[0]!, "approval")).toBe(false);
		expect(Object.hasOwn(selectFrames[0]!, "toolCallId")).toBe(false);

		// Approved write succeeded; denied write did not touch disk.
		expect(await Bun.file(temp.join("approved.txt")).text()).toBe("allowed");
		expect(await Bun.file(temp.join("denied.txt")).exists()).toBe(false);

		// Session journal tool_approval_requested entries correlate by toolCallId.
		const requestedIds: string[] = [];
		for await (const entry of readJsonl<Frame>(Bun.file(sessionFile).stream())) {
			if (entry.type === "custom" && entry.customType === "tool_approval_requested" && isRecord(entry.data)) {
				requestedIds.push(String(entry.data.toolCallId));
			}
		}
		expect(requestedIds).toEqual(["call-approve-1", "call-deny-2"]);
	}, 60_000);

	it("marks a tool approval's select prompt as an approval on the wire", async () => {
		await using temp = await TempDir.create("rpc-tool-approval-");
		const extensionPath = temp.join("scripted-bash.ts");
		// Scripted model: a user message becomes one bash call; its tool result ends the turn.
		await Bun.write(
			extensionPath,
			`
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
export default function (pi) {
	pi.registerProvider("scripted", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "scripted-key",
		api: "scripted-bash",
		models: [{ id: "bash", name: "Scripted bash", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
		streamSimple: (model, context) => {
			const stream = createAssistantMessageEventStream();
			const last = context.messages.findLast(entry => entry.role === "user" || entry.role === "toolResult");
			const message = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(), content: [{ type: "text", text: "done" }], stopReason: "stop",
			};
			stream.push({ type: "start", partial: message });
			if (last?.role === "user") {
				const toolCall = { type: "toolCall", id: "bash-" + context.messages.length, name: "bash", arguments: { command: "echo approval-probe" } };
				message.content = [toolCall];
				message.stopReason = "toolUse";
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			}
			stream.push({ type: "done", reason: message.stopReason, message });
			return stream;
		},
	});
}
`,
		);
		const child = spawnChild(
			temp,
			[
				CLI,
				"--trusted-extension",
				extensionPath,
				"--mode",
				"rpc-ui",
				"--approval-mode",
				"always-ask",
				"--no-session",
			],
			30_000,
		);
		// Denied, so the probe command never runs.
		const rpc = rpcClient(child, frame => (frame.method === "select" ? { value: "Deny" } : undefined));
		try {
			expect(
				await rpc.request({
					type: "set_model",
					id: "model",
					provider: "scripted",
					modelId: "bash",
				}),
			).toMatchObject({ success: true });
			await rpc.request({ type: "prompt", id: "run", message: "run the probe" }, "prompt_result");
		} finally {
			await rpc.close();
		}
		const selects = rpc.frames.filter(frame => frame.type === "extension_ui_request" && frame.method === "select");
		expect(selects).toEqual([expect.objectContaining({ options: expect.arrayContaining(["Deny"]), approval: true })]);
	}, 60_000);
});

describe("RPC select, input, and dialog requests", () => {
	it.each([
		{
			name: "keeps the label-only wire shape for bare options",
			options: ["Keep", "Deploy"],
			extra: {},
		},
		{
			name: "emits aligned trimmed descriptions",
			options: [
				"Keep",
				{ label: "Deploy", description: " Push to production " },
				{ label: "Preview", description: "   " },
			],
			extra: { optionDetails: [{}, { description: "Push to production" }, {}] },
		},
		{
			name: "carries checkbox state so hosts can show already-checked options",
			options: ["pytest", "go-quality", "Deploy", "Done selecting"],
			select: {
				initialIndex: 2,
				selectionMarker: "checkbox" as const,
				checkedIndices: [0, 1],
				markableCount: 3,
			},
			extra: {
				initialIndex: 2,
				selectionMarker: "checkbox",
				checkedIndices: [0, 1],
				markableCount: 3,
			},
		},
	])("select $name and resolves with the chosen label", async ({ options, select, extra }) => {
		const dialog = dialogHarness();
		const result = requestRpcSelect(dialog.pendingRequests, dialog.output, "Action", [...options], select);
		expect(dialog.wire()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "select",
			title: "Action",
			options: options.map(option => (typeof option === "string" ? option : option.label)),
			...extra,
		});
		// A plain select is not a permission prompt: hosts must not see an approval key at all.
		expect(Object.hasOwn(dialog.frame(), "approval")).toBe(false);
		dialog.respond({ value: "Deploy" });
		expect(await result).toBe("Deploy");
	});

	it("select carries approval=true when set", async () => {
		const dialog = dialogHarness();
		const result = requestRpcSelect(dialog.pendingRequests, dialog.output, "Action", ["Approve", "Deny"], {
			approval: true,
		});
		expect(dialog.wire()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "select",
			title: "Action",
			options: ["Approve", "Deny"],
			approval: true,
		});
		dialog.respond({ value: "Approve" });
		expect(await result).toBe("Approve");
	});

	it.each([
		["once", { value: "Approve Once" }, "once"],
		["session", { value: "Approve write for this session" }, "session"],
		["grant", { value: "Always Approve Directory: ~/src" }, { grant: "folder", always: true }],
		["cancel as deny", { cancelled: true }, "deny"],
	] as const)("approval select resolves %s and omits toolCallId when absent", async (_label, response, expected) => {
		const dialog = dialogHarness();
		const prompt = {
			full: "Allow tool: write\nPath: src/app.ts",
			compact: "Allow tool: write",
			session: "Approve write for this session",
			grants: [
				{
					scope: "folder" as const,
					label: "Approve Directory: ~/src",
					alwaysLabel: "Always Approve Directory: ~/src",
				},
			],
		};
		const result = requestRpcApproval(dialog.pendingRequests, dialog.output, prompt);
		expect(dialog.wire()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "select",
			title: prompt.full,
			options: [
				"Approve Directory: ~/src",
				"Always Approve Directory: ~/src",
				"Approve Once",
				"Approve write for this session",
				"Deny",
			],
			approval: true,
		});
		expect(Object.hasOwn(dialog.frame(), "toolCallId")).toBe(false);
		dialog.respond(response);
		expect(await result).toEqual(expected);
	});

	it("approval select forwards toolCallId and cancels the remote dialog on abort", async () => {
		const dialog = dialogHarness();
		const controller = new AbortController();
		const result = requestRpcApproval(
			dialog.pendingRequests,
			dialog.output,
			{ full: "Allow tool: bash\nCommand: echo hi", compact: "Allow tool: bash" },
			{ signal: controller.signal, toolCallId: "call_bash_1" },
		);
		const id = dialog.frame().id;
		expect(dialog.wire()).toEqual({
			type: "extension_ui_request",
			id,
			method: "select",
			title: "Allow tool: bash\nCommand: echo hi",
			options: ["Approve", "Deny"],
			approval: true,
			toolCallId: "call_bash_1",
		});
		controller.abort();
		expect(await result).toBe("deny");
		expect(dialog.frame(1)).toEqual({
			type: "extension_ui_request",
			id: expect.any(String),
			method: "cancel",
			targetId: id,
		});
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["explicit undefined", { toolCallId: undefined }, false],
		["empty string", { toolCallId: "" }, true],
	] as const)(
		"approval select handles %s toolCallId consistently with !== undefined",
		async (_label, dialogOptions, expectedPresent) => {
			const dialog = dialogHarness();
			const result = requestRpcApproval(
				dialog.pendingRequests,
				dialog.output,
				{ full: "Allow tool: bash", compact: "Allow tool: bash" },
				dialogOptions,
			);
			expect(Object.hasOwn(dialog.frame(), "toolCallId")).toBe(expectedPresent);
			if (expectedPresent) {
				expect(dialog.wire()).toMatchObject({ approval: true, toolCallId: dialogOptions.toolCallId });
			} else {
				expect(Object.hasOwn(dialog.wire(), "toolCallId")).toBe(false);
			}
			dialog.respond({ value: "Approve" });
			expect(await result).toBe("once");
		},
	);

	it.each([undefined, true, false])("input carries secret=%p on the wire only when given", async secret => {
		const dialog = dialogHarness();
		const result = requestRpcInput(
			dialog.pendingRequests,
			dialog.output,
			"API Key",
			"e.g. sk-…",
			secret === undefined ? undefined : { secret },
		);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "input",
			title: "API Key",
			placeholder: "e.g. sk-…",
			timeout: undefined,
			...(secret === undefined ? {} : { secret }),
		});
		expect(Object.hasOwn(dialog.frame(), "secret")).toBe(secret !== undefined);
		dialog.respond({ value: "token" });
		expect(await result).toBe("token");
	});

	it("cancels the remote dialog when its signal aborts", async () => {
		const dialog = dialogHarness();
		const controller = new AbortController();
		const result = requestRpcDialog(
			dialog.pendingRequests,
			dialog.output,
			{ signal: controller.signal },
			false,
			{
				method: "confirm",
				title: "High-risk command",
				message: "Allow this command?",
			},
			response => ("confirmed" in response ? response.confirmed : false),
		);
		const id = dialog.frame().id;
		controller.abort();

		expect(await result).toBe(false);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id,
			method: "confirm",
			title: "High-risk command",
			message: "Allow this command?",
		});
		expect(dialog.frame(1)).toEqual({
			type: "extension_ui_request",
			id: expect.any(String),
			method: "cancel",
			targetId: id,
		});
		expect(dialog.pendingRequests.size).toBe(0);
	});
});

const DEPLOY_FORM = `<form>
  <p>Which target?</p>
  <label><input type="radio" name="target" value="prod" checked> Production</label>
  <label><input type="radio" name="target" value="canary"> Canary</label>
  <label><input type="radio" name="target" value="legacy" disabled> Legacy</label>
  <p>Which checks?</p>
  <label><input type="checkbox" name="checks" value="lint"> Lint</label>
  <label><input type="checkbox" name="checks" value="smoke"> Smoke</label>
  <label><input type="checkbox" name="checks" value="e2e" disabled> End-to-end</label>
  <label>Replicas <input type="number" name="replicas" value="2" min="1"></label>
  <label>Owner <input type="text" name="owner"></label>
  <input type="hidden" name="release" value="r7">
</form>`;
const DEPLOY_DEFAULTS = {
	release: "r7",
	target: "prod",
	checks: [],
	replicas: 2,
	owner: "",
};

/** The protocol v1 limit `RpcFrameEncoder.maxIntactFrameBytes` reports. */
const FRAME_LIMIT = MAX_RPC_FRAME_BYTES - 1;

describe("RPC form dialog", () => {
	/** Opens `html` as a form dialog and answers it with `response`. */
	const DECK_FORM = `<form><booldeck><card name="fix"><p>Fix it?</p></card><card name="ship"><p>Ship it?</p></card></booldeck></form>`;

	function answerForm(html: string, response: object, options?: ExtensionUIDialogOptions) {
		const dialog = dialogHarness();
		const result = requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, html, options);
		dialog.respond(response);
		return { dialog, result };
	}

	it("sends the form in one frame and returns the submitted data checked against it", async () => {
		// Free text stands in as "Other", numbers arrive as text, and hidden inputs keep the form's value.
		const { dialog, result } = answerForm(
			DEPLOY_FORM,
			{
				data: {
					target: "staging",
					checks: ["smoke", "Rollback"],
					replicas: "3",
					owner: "ops",
					release: "tampered",
				},
			},
			{ timeout: 60_000 },
		);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "form",
			html: DEPLOY_FORM,
			timeout: 60_000,
		});
		expect(await result).toEqual({
			data: {
				release: "r7",
				target: "staging",
				checks: ["smoke", "Rollback"],
				replicas: 3,
				owner: "ops",
			},
		});
	});

	it.each([
		["no data object", DEPLOY_FORM, { data: ["prod"] }, "must carry a data object"],
		["a field the form lacks", DEPLOY_FORM, { data: { target: "prod", region: "eu" } }, 'unknown field "region"'],
		["a string for a checkbox group", DEPLOY_FORM, { data: { checks: "lint" } }, "must carry an array of strings"],
		[
			"an array for a radio group",
			DEPLOY_FORM,
			{ data: { target: ["prod"] } },
			"must carry one string, not an array",
		],
		["an option checked twice", DEPLOY_FORM, { data: { checks: ["lint", "lint"] } }, 'unexpected value "lint"'],
		[
			"two free-text answers in one group",
			DEPLOY_FORM,
			{ data: { checks: ["Rollback", "Bake"] } },
			'unexpected value "Bake"',
		],
		["a disabled radio option", DEPLOY_FORM, { data: { target: "legacy" } }, 'disabled option "legacy"'],
		["a disabled checkbox option", DEPLOY_FORM, { data: { checks: ["lint", "e2e"] } }, 'disabled option "e2e"'],
		["a number for a text input", DEPLOY_FORM, { data: { owner: 7 } }, 'Form field "owner" must carry a string'],
		[
			"a shared name's entry that no field of that name carries",
			`<form><label><input type="radio" name="pick" value="a"> A</label><label><input type="radio" name="pick" value="b"> B</label><label>Pick <input type="number" name="pick"></label></form>`,
			{ data: { pick: ["a"] } },
			'Form field "pick" must carry',
		],
		[
			"a card answer other than true or false",
			DECK_FORM,
			{ data: { fix: "yes" } },
			'Form card "fix" must carry true or false',
		],
	])("rejects %s", async (_case, html, response, message) => {
		const { dialog, result } = answerForm(html, response);
		await expect(result).rejects.toThrow(message);
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["gives an omitted checkbox group an empty array", DEPLOY_FORM, { target: "prod", replicas: 2 }, DEPLOY_DEFAULTS],
		[
			"accepts an echoed hidden fallback for an unchecked same-name checkbox",
			`<form><input type="hidden" name="enabled" value="off"><label><input type="checkbox" name="enabled" value="on"> Enabled</label></form>`,
			{ enabled: "off" },
			{ enabled: "off" },
		],
		[
			"drops a hidden value echoed inside a checkbox group's array instead of taking it as Other",
			`<form><input type="hidden" name="checks" value="none"><label><input type="checkbox" name="checks" value="lint"> Lint</label><label><input type="checkbox" name="checks" value="smoke"> Smoke</label></form>`,
			{ checks: ["none", "lint"] },
			{ checks: ["lint"] },
		],
		[
			"keeps a selection matching both a same-name hidden value and an enabled option",
			`<form><input type="hidden" name="tier" value="basic"><label>Tier <select name="tier" required><option value="">Pick one</option><option value="basic">Basic</option><option value="pro">Pro</option></select></label></form>`,
			{ tier: "basic" },
			{ tier: "basic" },
		],
		[
			"keeps an Other answer that matches a same-name hidden value",
			`<form><input type="hidden" name="tier" value="custom"><label><input type="radio" name="tier" value="basic" required> Basic</label><label><input type="radio" name="tier" value="pro"> Pro</label></form>`,
			{ tier: "custom" },
			{ tier: "custom" },
		],
		[
			"accepts an answer breaking the form's rules, as form dialogs only flag them",
			`<form><label>Name <input type="text" name="name" required></label><label>Workers <input type="number" name="workers" min="1"></label></form>`,
			{ workers: 0 },
			{ name: "", workers: 0 },
		],
		[
			"gives a shared name's entry to the field whose shape carries it",
			`<form><label><input type="radio" name="pick" value="a"> A</label><label><input type="radio" name="pick" value="b"> B</label><label><input type="checkbox" name="pick" value="x"> X</label><label><input type="checkbox" name="pick" value="y"> Y</label></form>`,
			{ pick: ["x"] },
			{ pick: ["x"] },
		],
		[
			"treats an omitted field named like an Object.prototype member as absent",
			`<form><label>Constructor <input type="text" name="constructor"></label><label>Target <input type="text" name="target"></label></form>`,
			{ target: "prod" },
			{ constructor: "", target: "prod" },
		],
		[
			"accepts a value whose enabled option follows a disabled duplicate",
			`<form><label><input type="radio" name="tier" value="basic" disabled> Basic (sold out)</label><label><input type="radio" name="tier" value="basic"> Basic</label><label><input type="radio" name="tier" value="pro"> Pro</label></form>`,
			{ tier: "basic" },
			{ tier: "basic" },
		],
		["takes a card's boolean and leaves a skipped card out", DECK_FORM, { fix: false }, { fix: false }],
	])("%s", async (_case, html, data, expected) => {
		expect(await answerForm(html, { data }).result).toEqual({ data: expected });
	});

	it("keeps a control named __proto__ as an ordinary key of the data", async () => {
		const json = '{"__proto__":"x","target":"prod"}';
		const { result } = answerForm(
			`<form><label>Proto <input type="text" name="__proto__"></label><label>Target <input type="text" name="target"></label></form>`,
			{ data: JSON.parse(json) },
		);
		// The model reads the data as JSON, so the key must survive serialization.
		expect(JSON.stringify((await result)?.data)).toBe(json);
	});

	it.each([
		["already too large raw", `<img src="data:image/png;base64,${"A".repeat(FRAME_LIMIT)}">`],
		// 750 KB raw, 1.5 MB once every U+2028 is written as `\u2028`.
		["too large only once its line separators are escaped", `<p>${"\u2028".repeat(250_000)}</p>`],
	])("fails a form %s without sending a truncated copy", async (_case, body) => {
		const dialog = dialogHarness();
		dialog.output.mockImplementation(() => {
			throw new Error("form frame sent");
		});
		const html = `<form>${body}<input type="text" name="owner" required></form>`;
		await expect(requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, html)).rejects.toThrow(
			"too large",
		);
		expect(dialog.output).not.toHaveBeenCalled();
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["omp's timer fires", 5, undefined],
		["the host reports its own timeout", undefined, { cancelled: true, timedOut: true }],
	])(
		"submits the form's defaults when %s, and resolves a plain cancel as cancelled",
		async (_case, timeout, response) => {
			const dialog = dialogHarness();
			const onTimeout = vi.fn();
			const result = requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, DEPLOY_FORM, {
				timeout,
				onTimeout,
			});
			if (response) dialog.respond(response);
			expect(await result).toEqual({ data: DEPLOY_DEFAULTS, timedOut: true });
			expect(onTimeout).toHaveBeenCalledTimes(1);

			expect(await answerForm(DEPLOY_FORM, { cancelled: true }).result).toBeUndefined();
		},
	);
});

describe("RPC ask dialog", () => {
	const dbQuestion: ExtensionAskDialogQuestion = {
		id: "db",
		question: "Which database?",
		options: [{ label: "Postgres" }, { label: "SQLite", description: "Embedded" }],
		recommended: 1,
	};
	const featuresQuestion: ExtensionAskDialogQuestion = {
		id: "features",
		question: "Which features?",
		options: [{ label: "Auth" }, { label: "Billing" }, { label: "Search" }],
		multi: true,
	};
	const dbResult = {
		id: "db",
		question: "Which database?",
		options: ["Postgres", "SQLite"],
		multi: false,
	};
	const featuresResult = {
		id: "features",
		question: "Which features?",
		options: ["Auth", "Billing", "Search"],
		multi: true,
	};

	function openAsk(options?: ExtensionUIDialogOptions) {
		const dialog = dialogHarness();
		const result = requestRpcAskDialog(
			dialog.pendingRequests,
			dialog.output,
			[dbQuestion, featuresQuestion],
			options,
		);
		return { dialog, result };
	}

	it("sends every question in one ask frame and returns the validated, trimmed answers", async () => {
		const { dialog, result } = openAsk();
		expect(dialog.output).toHaveBeenCalledTimes(1);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "ask",
			questions: [dbQuestion, featuresQuestion],
			timeout: undefined,
		});

		dialog.respond({
			answers: [
				{ id: "db", selectedOptions: ["Postgres"], customInput: "   " },
				{
					id: "features",
					selectedOptions: ["Search", "Auth"],
					customInput: "  Export  ",
				},
			],
		});
		expect(await result).toEqual({
			kind: "submit",
			results: [
				{ ...dbResult, selectedOptions: ["Postgres"], customInput: undefined },
				{
					...featuresResult,
					selectedOptions: ["Search", "Auth"],
					customInput: "Export",
				},
			],
		});
	});

	const validDb = { id: "db", selectedOptions: ["Postgres"] };
	const validFeatures = { id: "features", selectedOptions: ["Auth"] };
	it.each([
		["too few answers", [validDb]],
		["answers out of question order", [validFeatures, validDb]],
		["an unknown option label", [{ id: "db", selectedOptions: ["MySQL"] }, validFeatures]],
		["a duplicated option", [validDb, { id: "features", selectedOptions: ["Auth", "Auth"] }]],
		["two options on a single-select", [{ id: "db", selectedOptions: ["Postgres", "SQLite"] }, validFeatures]],
		["an option plus custom input on a single-select", [{ ...validDb, customInput: "DuckDB" }, validFeatures]],
	])("rejects %s", async (_case, answers) => {
		const { dialog, result } = openAsk();
		dialog.respond({ answers });
		await expect(result).rejects.toThrow(Error);
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["omp's timer fires", 5, undefined],
		["the host reports its own timeout", undefined, { cancelled: true, timedOut: true }],
	])("answers every question with its recommended option when %s", async (_case, timeout, response) => {
		const onTimeout = vi.fn();
		const { dialog, result } = openAsk({ timeout, onTimeout });
		if (response) dialog.respond(response);

		expect(await result).toEqual({
			kind: "submit",
			results: [
				{
					...dbResult,
					selectedOptions: ["SQLite"],
					customInput: undefined,
					timedOut: true,
				},
				{
					...featuresResult,
					selectedOptions: ["Auth"],
					customInput: undefined,
					timedOut: true,
				},
			],
		});
		expect(onTimeout).toHaveBeenCalledTimes(1);
		// omp settled the dialog; only its own timer must tell the host to close it.
		const cancels = dialog.output.mock.calls
			.map(([frame]) => frame)
			.filter(frame => "method" in frame && frame.method === "cancel");
		expect(cancels).toEqual(timeout === undefined ? [] : [expect.objectContaining({ targetId: dialog.frame().id })]);
	});

	it("resolves a plain host cancel as a cancelled dialog", async () => {
		const onTimeout = vi.fn();
		const { dialog, result } = openAsk({ onTimeout });
		dialog.respond({ cancelled: true });
		expect(await result).toBeUndefined();
		expect(onTimeout).not.toHaveBeenCalled();
	});
});
