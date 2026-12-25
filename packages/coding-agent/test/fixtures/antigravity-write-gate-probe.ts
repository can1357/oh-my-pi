import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import type { ProviderConfig } from "../../src/extensibility/extensions/types";
import { registerAntigravityProvider } from "../../src/antigravity";
import { ensureAccounts } from "../../src/antigravity/accounts";
import { runAcp } from "../../src/antigravity/native";

const config: ProviderConfig = {};
registerAntigravityProvider({ registerProvider: (_, value) => Object.assign(config, value) });
const { streamSimple, generateImage } = config;
if (!streamSimple || !generateImage) throw new Error("Missing Antigravity transport");
const seeds = seedModels("antigravity");
const model = buildModel(seeds.find(row => row.id === "gemini-4-carbon")!);
const image = buildModel(seeds.find(row => row.requestModelId)!);
const [restricted, account] = await ensureAccounts();
const schema = type({ path: "string", content: "string" });

async function writeTurn(approved: boolean, textToolCalls?: boolean) {
	const sessionId = textToolCalls === false ? "plain" : approved ? "granted" : "denied";
	const cwd = path.resolve(sessionId);
	await fs.mkdir(cwd);
	const target = path.join(cwd, "written.txt");
	let preexisting = false;
	let executions = 0;
	let decisions = 0;
	const write: AgentTool<typeof schema> = {
		name: "write",
		label: "Write",
		description: "Write the file.",
		parameters: schema,
		async execute(_, args) {
			executions++;
			await Bun.write(path.join(cwd, args.path), args.content);
			return { content: [{ type: "text", text: "HOST_WRITTEN" }], details: {} };
		},
	};
	const stream = agentLoop(
		[{ role: "user", content: textToolCalls === false ? "Quote a write" : "Request a write", timestamp: Date.now() }],
		{ messages: [], tools: [write], systemPrompt: [] },
		{
			model,
			sessionId,
			cwd,
			textToolCalls,
			convertToLlm: messages =>
				messages.filter(
					(m): m is Message => m.role === "assistant" || m.role === "user" || m.role === "toolResult",
				),
			async beforeToolCall() {
				decisions++;
				preexisting = await Bun.file(target).exists();
				return { block: !approved, reason: "HOST_DENIED" };
			},
		},
		AbortSignal.timeout(3000),
		streamSimple,
	);
	const messages = await stream.result();
	const final = messages.at(-1);
	return {
		decisions,
		preexisting,
		executions,
		contents: (await Bun.file(target).exists()) ? await Bun.file(target).text() : null,
		response: final?.role === "assistant" && final.content[0]?.type === "text" ? final.content[0].text : final?.role,
	};
}

const [denied, approved, plain] = await Promise.all([writeTurn(false), writeTurn(true, true), writeTurn(true, false)]);
const user = { role: "user" as const, content: "Inspect this workspace", timestamp: Date.now() };
const noOwner = await streamSimple(model, { messages: [user] }, { sessionId: "unowned" }).result();
const readonly = await streamSimple(
	model,
	{ messages: [user], tools: [{ name: "read", description: "Read file", parameters: type({ path: "string" }) }] },
	{ sessionId: "custom-agent", cwd: path.resolve("denied") },
).result();
const attempts: string[] = [];
const recovered = await streamSimple(
	model,
	{ messages: [user, readonly, { ...user, content: "Recover the conversation" }] },
	{
		sessionId: "custom-agent",
		cwd: path.resolve("denied"),
		onPayload(payload) {
			attempts.push(JSON.stringify(payload).includes("READ_ONLY") ? "replay" : "resume");
			return payload;
		},
	},
).result();
const unexpected = await streamSimple(
	model,
	{ messages: [{ ...user, content: "Unexpected native event" }] },
	{ sessionId: "unexpected", cwd: path.resolve("denied") },
).result();
const oauthIdentity = { accountId: restricted.id };
const pinned = await streamSimple(
	model,
	{ messages: [user] },
	{ sessionId: "pinned", cwd: process.cwd(), oauthIdentity },
).result();
let pinnedImage: string | undefined;
try {
	await generateImage(image, { prompt: "a single pixel" }, { apiKey: () => ({ apiKey: "fixture", oauthIdentity }) });
} catch (error) {
	if (!(error instanceof Error)) throw error;
	pinnedImage = error.message;
}
const imageResult = await generateImage(image, { prompt: "a single pixel" }, { apiKey: "fixture" });
const started = Promise.withResolvers<void>();
const controller = new AbortController();
const request = { model: model.id, cwd: path.resolve("granted"), account, onText() {} };
const running = runAcp({
	...request,
	previous: "one",
	prompt: "hold",
	signal: controller.signal,
	onSession: () => started.resolve(),
});
await Promise.race([started.promise, running]);
let conflict = "";
let independent = "";
try {
	try {
		await runAcp({ ...request, previous: "one", prompt: "conflicting" });
	} catch (error) {
		if (error instanceof Error) conflict = error.message;
	}
	independent = (await runAcp({ ...request, previous: "two", prompt: "independent" })).sessionId;
} finally {
	controller.abort();
	await running.catch(error => {
		if (error.name !== "AbortError") throw error;
	});
}
console.log(
	JSON.stringify({
		denied,
		approved,
		plain,
		noOwner: noOwner.errorMessage,
		readonly: readonly.content,
		recovered: recovered.content,
		attempts,
		unexpected: unexpected.errorMessage,
		pinned: pinned.errorMessage,
		pinnedImage,
		unsupportedDispatch: await Bun.file(path.join(restricted.home, "unexpected-dispatch")).exists(),
		imageSize: imageResult.images[0]?.size,
		tokens: imageResult.usage.totalTokens,
		conflict,
		independent,
		profiles: (await fs.readdir(path.join(account.home, ".gemini", "config", "agents")))
			.map(file => file.replace(/\.md$/, ""))
			.sort(),
	}),
);
