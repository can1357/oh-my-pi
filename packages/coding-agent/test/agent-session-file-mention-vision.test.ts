import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestImageDescriptions } from "./helpers/image-description";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

it("describes an @-mentioned image for a text-only model (#16853)", async () => {
	using dir = TempDir.createSync("omp-file-mention-vision-");
	const imagePath = dir.join("shot.png");
	await Bun.write(imagePath, Buffer.from(PNG_BASE64, "base64"));

	const authStorage = await AuthStorage.create(":memory:");
	using _authCleanup = { [Symbol.dispose]: () => authStorage.close() };
	authStorage.keys.setRuntime("anthropic", "test-key");
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const textOnly: Model = { ...bundled, input: ["text"] };
	const mock = createMockModel({ responses: [{ content: ["ok"] }] });
	const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	const descriptions = createTestImageDescriptions({
		modelRegistry,
		settings,
		artifactsDir: dir.path(),
		description: "a single grey pixel",
	});
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: textOnly, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
			transformProviderContext: descriptions.transform,
		}),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry,
	});
	await using _sessionCleanup = { [Symbol.asyncDispose]: () => session.dispose() };

	await session.prompt(`@${imagePath} what does this say?`);

	expect(descriptions.calls).toHaveLength(1);
	const request = JSON.stringify(mock.calls[0]?.context.messages);
	expect(request).toContain("a single grey pixel");
	expect(request).not.toContain('"type":"image"');
});
