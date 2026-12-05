import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ImageContent, Message, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isNonDeobfuscatedWritePath } from "@oh-my-pi/pi-coding-agent/sdk";
import { runEvalWrite } from "@oh-my-pi/pi-coding-agent/eval/write-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { obfuscateMessages, obfuscateNativeReplay } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { maskAssistantMessage } from "@oh-my-pi/pi-coding-agent/secrets/provider-stream";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import {
	completePreparedWithSecretBoundary,
	completeWithSecretBoundary,
	obfuscateTextsWithBoundary,
	obfuscateValueWithBoundary,
	prepareSideCompletionContext,
} from "@oh-my-pi/pi-coding-agent/secrets/side-completion";
import { TempDir } from "@oh-my-pi/pi-utils";

const KEY = "Q".repeat(43);
const SECRET = "sk_live_boundary_secret_987654";

function makeObfuscator(): SecretObfuscator {
	return new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "api-key" }], KEY);
}

describe("secrets message-transform parity", () => {
	it("redacts image URLs, providerFile URIs, toolResult providerMetadata, and assistant extras identically to maskAssistantMessage", () => {
		const obfuscator = makeObfuscator();
		const imageBlock: ImageContent = {
			type: "image",
			data: "AAAA",
			mimeType: "image/png",
			url: `https://files.example.com/${SECRET}/shot.png`,
			providerFile: { id: "file-1", uri: `https://api.example.com/files/${SECRET}`, provider: "anthropic" },
		};
		const userMsg: Message = {
			role: "user",
			content: [{ type: "text", text: `check ${SECRET}` }, imageBlock],
			timestamp: 1,
		};
		const toolResultMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: `found ${SECRET}` }, imageBlock],
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: `https://img.example.com/${SECRET}` },
				acknowledgedSafetyChecks: [{ id: "sc-1", code: "warn", message: `leak ${SECRET}` }],
			},
			timestamp: 2,
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tc-2",
			name: "computer",
			arguments: { url: `https://app.example.com/${SECRET}` },
			providerMetadata: {
				type: "computer",
				providerItemId: "cc-2",
				actions: [{ type: "type", text: `type ${SECRET}` }],
				pendingSafetyChecks: [{ id: "sc-2", code: "confirm", message: `confirm ${SECRET}` }],
			},
		};
		const assistantMsg: AssistantMessage = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: `upstream rejected ${SECRET}`,
			errorClassificationMessage: `classified error ${SECRET}`,
			toolCallAbortMessages: { "tc-2": `aborted with ${SECRET}` },
			inputTransformations: [{ type: "rewrite", path: `/repo/${SECRET}`, reason: `reason ${SECRET}` }],
			fallbackCreditHandle: {
				token: "tok",
				params: { model: "claude", messages: [], max_tokens: 1, stream: true },
				expiresAt: Date.now() + 60_000,
				refusedContent: [{ type: "text", text: `refused ${SECRET}` }],
			},
			stopDetails: {
				type: "refusal",
				explanation: `stopped on ${SECRET}`,
			},
			providerPayload: {
				type: "anthropicCompaction",
				provider: "anthropic",
				content: `compact ${SECRET}`,
			},
			content: [
				{
					type: "thinking",
					thinking: `plan ${SECRET}`,
					thinkingSignature: JSON.stringify({
						reasoningDetails: [{ type: "reasoning.text", text: `detail ${SECRET}`, index: 0 }],
					}),
				},
				{
					type: "anthropicServerTool",
					block: {
						type: "server_tool_use",
						id: "srv-1",
						name: "web_search",
						input: { query: `search ${SECRET}` },
					},
				},
				imageBlock,
				toolCall,
			],
			timestamp: 3,
		};
		const [maskedUser, maskedToolResult, maskedAssistant] = obfuscateMessages(obfuscator, [
			userMsg,
			toolResultMsg,
			assistantMsg,
		]);
		const liveMaskedAssistant = maskAssistantMessage(makeObfuscator(), assistantMsg);

		for (const payload of [maskedUser, maskedToolResult, maskedAssistant, liveMaskedAssistant]) {
			const serialized = JSON.stringify(payload);
			expect(serialized).not.toContain(SECRET);
			expect(serialized).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		}
		expect(JSON.stringify(maskedAssistant)).toBe(JSON.stringify(liveMaskedAssistant));
	});

	it("redacts computer_call safety checks, computer_call_output, input_image, and input_file in native replay while keeping data URLs", () => {
		const obfuscator = makeObfuscator();
		const replay: Array<Record<string, unknown>> = [
			{
				type: "computer_call",
				call_id: "cc-1",
				action: { type: "type", text: `type ${SECRET}` },
				pending_safety_checks: [{ id: "psc-1", code: "c1", message: `safety ${SECRET}` }],
			},
			{
				type: "computer_call_output",
				call_id: "cc-1",
				output: {
					type: "computer_screenshot",
					file_id: `file_${SECRET}`,
					image_url: `https://img.example.com/${SECRET}.png`,
				},
				acknowledged_safety_checks: [{ id: `ack-${SECRET}`, code: `code-${SECRET}`, message: `ack ${SECRET}` }],
			},
			{
				type: "input_image",
				image_url: `https://cdn.example.com/${SECRET}.jpg`,
			},
			{
				type: "input_image",
				image_url: "data:image/png;base64,iVBORw0KGgo=",
			},
			{
				type: "input_file",
				file_url: `https://files.example.com/${SECRET}.pdf`,
				filename: `secret-${SECRET}.pdf`,
			},
		];

		const masked = obfuscateNativeReplay(
			obfuscator,
			{ providerPayload: { type: "openaiResponsesHistory", items: replay } },
			new Set(),
		);
		const items = masked.providerPayload?.type === "openaiResponsesHistory" ? masked.providerPayload.items : [];
		const serialized = JSON.stringify(items);
		expect(serialized).not.toContain(SECRET);
		expect(serialized).toContain("data:image/png;base64,iVBORw0KGgo=");
		const outputItem = items[1];
		expect(
			outputItem && typeof outputItem === "object" && "output" in outputItem
				? JSON.stringify(outputItem.output)
				: "",
		).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		const fileItem = items[4];
		expect(
			fileItem && typeof fileItem === "object" && "filename" in fileItem ? String(fileItem.filename) : "",
		).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("identifies non-deobfuscated write targets across case, selectors, and agent URIs", () => {
		expect(isNonDeobfuscatedWritePath("OUT://reply")).toBe(true);
		expect(isNonDeobfuscatedWritePath("[out://reply#1234]")).toBe(true);
		expect(isNonDeobfuscatedWritePath("out://reply:1-5")).toBe(true);
		expect(isNonDeobfuscatedWritePath("agent://worker1")).toBe(true);
		expect(isNonDeobfuscatedWritePath("src/out.ts")).toBe(false);
		expect(isNonDeobfuscatedWritePath(undefined)).toBe(false);
	});

	it("exports dynamic regex mappings so child obfuscators deobfuscate parent-minted placeholders", () => {
		const parent = new SecretObfuscator([{ type: "regex", content: "ghp_[A-Za-z0-9]{12}" }], KEY);
		const token = "ghp_AbCdEf123456";
		const masked = parent.obfuscate(`token=${token}`);
		expect(masked).not.toContain(token);
		expect(masked).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);

		const child = new SecretObfuscator([], KEY);
		child.importDynamicMappings(parent.exportDynamicMappings());
		expect(child.getNamedSecrets()).toEqual([]);
		expect(child.deobfuscate(masked)).toBe(`token=${token}`);
	});

	it("completeWithSecretBoundary obfuscates systemPrompt when requested and masks thrown errors", async () => {
		const obfuscator = makeObfuscator();
		const settings = Settings.isolated({ "secrets.enabled": "on" });
		let seenSystem = "";
		await expect(
			completeWithSecretBoundary(
				{
					systemPrompt: [`sys ${SECRET}`],
					messages: [{ role: "user", content: `usr ${SECRET}`, timestamp: 1 }],
				},
				{ obfuscator, settings, obfuscateSystemPrompt: true },
				async safeContext => {
					seenSystem = safeContext.systemPrompt?.[0] ?? "";
					throw new Error(`provider failed with ${SECRET}`);
				},
			),
		).rejects.toThrow(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		expect(seenSystem).not.toContain(SECRET);
		expect(seenSystem).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("drops toolCall.rawBlock when JSON-escaped secret appears in replayed content and fallbackCreditHandle.refusedContent", () => {
		const escapedSecret = 'sk_live_"quote"\nnext\\slash_99';
		const obfuscator = new SecretObfuscator(
			[{ type: "plain", content: escapedSecret, friendlyName: "esc-key" }],
			KEY,
		);
		const jsonEscapedRawBlock = JSON.stringify({
			type: "tool_use",
			id: "call_1",
			name: "bash",
			input: { cmd: `echo ${escapedSecret}` },
		});
		const assistant = {
			role: "assistant" as const,
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse" as const,
			timestamp: 1,
			content: [
				{
					type: "toolCall" as const,
					id: "call_1",
					name: "bash",
					arguments: { cmd: `echo ${escapedSecret}` },
					rawBlock: jsonEscapedRawBlock,
				},
			],
			fallbackCreditHandle: {
				token: "tok",
				params: { model: "claude-sonnet-4-5", messages: [], max_tokens: 100, stream: true as const },
				expiresAt: 1,
				refusedContent: [
					{
						type: "toolCall" as const,
						id: "call_2",
						name: "bash",
						arguments: { cmd: `echo ${escapedSecret}` },
						rawBlock: jsonEscapedRawBlock,
					},
				],
			},
		};

		const [transformed] = obfuscateMessages(obfuscator, [assistant]);
		expect(transformed.role).toBe("assistant");
		if (transformed.role !== "assistant") throw new Error("expected assistant");
		const mainToolCall = transformed.content[0];
		expect(mainToolCall?.type).toBe("toolCall");
		if (mainToolCall?.type !== "toolCall") throw new Error("expected toolCall");
		expect(mainToolCall.rawBlock).toBeUndefined();
		expect(JSON.stringify(mainToolCall.arguments)).not.toContain(escapedSecret);

		const refusedToolCall = transformed.fallbackCreditHandle?.refusedContent?.[0];
		expect(refusedToolCall?.type).toBe("toolCall");
		if (refusedToolCall?.type !== "toolCall") throw new Error("expected refused toolCall");
		expect(refusedToolCall.rawBlock).toBeUndefined();
		expect(JSON.stringify(refusedToolCall.arguments)).not.toContain(escapedSecret);
	});
	it("precollects regex secrets across structured values in obfuscateValueWithBoundary", () => {
		const obfuscator = new SecretObfuscator(
			[
				{ type: "plain", content: "OTHERSECRET_99999", friendlyName: "TOKABC123" },
				{ type: "regex", content: "tok_[a-z0-9]{6}" },
			],
			KEY,
		);
		const redacted = obfuscateValueWithBoundary(obfuscator, {
			first: "OTHERSECRET_99999",
			second: "tok_abc123",
		});
		expect(redacted.first).not.toContain("TOKABC123");
		expect(redacted.second).not.toContain("tok_abc123");
	});

	it("includes dynamic system prompts in shared collision scan in completeWithSecretBoundary", async () => {
		const obfuscator = new SecretObfuscator(
			[
				{ type: "plain", content: "OTHERSECRET_99999", friendlyName: "TOKABC123" },
				{ type: "regex", content: "tok_[a-z0-9]{6}" },
			],
			KEY,
		);
		let seenUserText = "";
		let seenSystemPrompt = "";
		await completeWithSecretBoundary(
			{
				systemPrompt: ["prompt with tok_abc123"],
				messages: [{ role: "user", content: "msg with OTHERSECRET_99999", timestamp: 1 }],
			},
			{ obfuscator, obfuscateSystemPrompt: true },
			async safeContext => {
				seenUserText = String(safeContext.messages[0]?.content ?? "");
				seenSystemPrompt = safeContext.systemPrompt?.[0] ?? "";
				return {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				};
			},
		);
		expect(seenUserText).not.toContain("TOKABC123");
		expect(seenSystemPrompt).not.toContain("tok_abc123");
	});

	it("precollects regex secrets across related strings in obfuscateTextsWithBoundary", () => {
		const obfuscator = new SecretObfuscator(
			[
				{ type: "plain", content: "OTHERSECRET_99999", friendlyName: "TOKABC123" },
				{ type: "regex", content: "tok_[a-z0-9]{6}" },
			],
			KEY,
		);
		const [safeSystem, safeUser, missing] = obfuscateTextsWithBoundary(obfuscator, [
			"system with OTHERSECRET_99999",
			"user with tok_abc123",
			undefined,
		]);
		expect(safeSystem).not.toContain("TOKABC123");
		expect(safeUser).not.toContain("tok_abc123");
		expect(missing).toBeUndefined();
	});

	it("applies transport credential redaction to prepared safeContext even without an obfuscator", async () => {
		const settings = Settings.isolated({ "secrets.enabled": "on" });
		const githubToken = ["ghp_", "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5"].join("");
		const prepared = prepareSideCompletionContext(
			{
				systemPrompt: [`sys ${githubToken}`],
				messages: [{ role: "user", content: `usr ${githubToken}`, timestamp: 1 }],
			},
			{ obfuscator: undefined, settings },
		);
		expect(prepared.wasObfuscating).toBe(false);
		expect(prepared.credentialRedaction).toBe(true);
		expect(prepared.context.systemPrompt?.[0]).toBe("sys [github_token_redacted]");
		expect(prepared.context.messages[0]?.content).toBe("usr [github_token_redacted]");

		let seenMetaWasObfuscating: boolean | undefined;
		await completePreparedWithSecretBoundary(prepared, async (safeContext, meta) => {
			seenMetaWasObfuscating = meta.wasObfuscating;
			expect(safeContext.messages[0]?.content).toBe("usr [github_token_redacted]");
			return {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			};
		});
		expect(seenMetaWasObfuscating).toBe(false);
	});

	it("keeps send-time obfuscation snapshot in completeWithSecretBoundary if obfuscation disables mid-flight", async () => {
		const obfuscator = makeObfuscator();
		let seenMetaWasObfuscating: boolean | undefined;
		const response = await completeWithSecretBoundary(
			{
				messages: [{ role: "user", content: `prompt ${SECRET}`, timestamp: 1 }],
			},
			{ obfuscator },
			async (_safeContext, meta) => {
				seenMetaWasObfuscating = meta.wasObfuscating;
				obfuscator.setObfuscating(false);
				return {
					role: "assistant",
					content: [{ type: "text", text: `reply ${SECRET}` }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				};
			},
		);
		expect(seenMetaWasObfuscating).toBe(true);
		const replyBlock = response.content[0];
		expect(replyBlock?.type).toBe("text");
		if (replyBlock?.type === "text") {
			expect(replyBlock.text).not.toContain(SECRET);
			expect(replyBlock.text).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		}
	});

	it("preserves regex-minted deobfuscation aliases when SessionSecrets.reconfigure switches on -> auto", async () => {
		using temp = TempDir.createSync("@omp-reconfigure-auto-");
		const settings = Settings.isolated({ "secrets.enabled": "auto" });
		const initial = new SecretObfuscator([{ type: "regex", content: "ghp_[A-Za-z0-9]{18}" }], KEY);
		const rawToken = "ghp_ReconfigSecret12345";
		const placeholder = initial.obfuscate(rawToken);
		expect(placeholder).not.toBe(rawToken);

		const sessionSecrets = new SessionSecrets(settings, temp.path(), () => temp.path(), temp.path(), initial);
		await sessionSecrets.reconfigure();

		const rebuilt = sessionSecrets.obfuscator;
		expect(rebuilt).toBeDefined();
		expect(rebuilt!.deobfuscate(placeholder)).toBe(rawToken);
		// Scanner is off in auto mode, so new occurrences are not forward-redacted.
		expect(rebuilt!.obfuscate(rawToken)).toBe(rawToken);
		sessionSecrets.dispose();
	});

	it("runEvalWrite writes to the deobfuscated path on disk while returning a masked path to eval callers", async () => {
		using temp = TempDir.createSync("@omp-eval-write-secret-");
		const pathSecret = "proj_secret_dir_887766";
		const bodySecret = "sk_live_eval_body_554433";
		const obfuscator = new SecretObfuscator(
			[
				{ type: "plain", content: pathSecret, friendlyName: "dir-secret" },
				{ type: "plain", content: bodySecret, friendlyName: "body-secret" },
			],
			KEY,
		);
		const realFilePath = `${temp.path()}/${pathSecret}/out.txt`;
		const maskedFilePath = obfuscator.obfuscate(realFilePath);
		const maskedBody = obfuscator.obfuscate(`key=${bodySecret}`);
		expect(maskedFilePath).not.toContain(pathSecret);
		expect(maskedBody).not.toContain(bodySecret);

		const session = {
			cwd: temp.path(),
			settings: Settings.isolated({ "secrets.enabled": "on" }),
			getToolContext: () => ({
				toolSecrets: {
					prepareArguments: (args: Record<string, unknown>) => ({
						...args,
						path: typeof args.path === "string" ? obfuscator.deobfuscate(args.path) : args.path,
						content: typeof args.content === "string" ? obfuscator.deobfuscate(args.content) : args.content,
					}),
					sanitizeArguments: (args: Record<string, unknown>) => args,
					transformResult: <T>(r: T) => r,
					sanitizeText: (text: string) => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
				},
			}),
		} as unknown as ToolSession;

		const returnedPath = await runEvalWrite({ path: maskedFilePath, content: maskedBody }, { session });
		expect(returnedPath).not.toContain(pathSecret);
		expect(returnedPath).toBe(maskedFilePath);
		expect(await Bun.file(realFilePath).text()).toBe(`key=${bodySecret}`);
	});
});
