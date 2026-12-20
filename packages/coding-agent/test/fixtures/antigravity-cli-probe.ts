import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getCustomApi } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { createAgentSession, loadCliExtensionProviders } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const settings = await Settings.init({
	inMemory: true,
	cwd: process.cwd(),
	overrides: { extensions: [], disabledExtensions: [] },
});
const authStorage = await AuthStorage.create(":memory:");
const modelRegistry = new ModelRegistry(authStorage);
try {
	await loadCliExtensionProviders(modelRegistry, settings, process.cwd(), { disableExtensionDiscovery: true });
	const model = modelRegistry
		.getAll("all")
		.find(item => item.provider === "antigravity" && item.id === "gemini-4-carbon");
	if (!model) throw new Error("Antigravity chat model was not registered.");
	const api = getCustomApi(model.api);
	if (!api) throw new Error("Antigravity custom API was not registered.");
	const stream = api.streamSimple(
		model,
		{
			systemPrompt: ["System prompt"],
			messages: [{ role: "user", content: "Reply with CLI_OK", timestamp: Date.now() }],
		},
		{ sessionId: "antigravity-cli-probe", cwd: process.cwd() },
	);
	let text = "";
	let error = "";
	for await (const event of stream) {
		if (event.type === "text_delta") text += event.delta;
		else if (event.type === "error") error = event.error.errorMessage ?? "stream error";
	}
	if (error) throw new Error(error);
	console.log(`TEXT:${text}`);
	const open = async (name: string, taskDepth: number) => {
		const cwd = path.join(os.homedir(), name);
		await fs.mkdir(cwd);
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			model,
			cwd,
			agentDir: cwd,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			taskDepth,
			toolNames: ["read"],
			rules: [],
			preloadedCustomToolPaths: [],
			deferInteractiveStartupWork: true,
		});
		const { onPayload } = session.prepareSimpleStreamOptions({});
		const sessionId = sessionManager.getSessionId();
		return {
			run(id = sessionId, parentSessionId?: string) {
				return api
					.streamSimple(
						model,
						{
							messages: [{ role: "user", content: "session_owner", timestamp: Date.now() }],
						},
						{ sessionId: id, parentSessionId, onPayload },
					)
					.result();
			},
			sessionId,
			async [Symbol.asyncDispose]() {
				await session.dispose();
			},
		};
	};
	await using parent = await open("parent-root", 0);
	await using child = await open("child-root", 1);
	const [root, sub, side, mismatch] = await Promise.all([
		parent.run(),
		child.run(),
		parent.run("side", parent.sessionId),
		child.run(parent.sessionId),
	]);
	console.log(
		JSON.stringify(
			[root, sub, side, mismatch].map(reply =>
				reply.content[0]?.type === "text" ? reply.content[0].text : reply.errorMessage,
			),
		),
	);
} finally {
	authStorage.close();
	resetSettingsForTest();
}
