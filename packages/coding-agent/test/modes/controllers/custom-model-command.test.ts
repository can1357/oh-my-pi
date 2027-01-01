import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCustomModelCommand } from "@oh-my-pi/pi-coding-agent/modes/controllers/custom-model-controller";
import { listCustomProviders } from "@oh-my-pi/pi-coding-agent/config/custom-provider-config";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
interface DialogOptions {
	secret?: boolean;
}

const tempDirs: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
	for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
});

function tempModelFile(content: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-custom-model-cmd-"));
	tempDirs.push(dir);
	const file = path.join(dir, "models.yml");
	fs.writeFileSync(file, content, "utf8");
	return file;
}

function localEndpoint(handler: (request: Request) => Response): {
	url: string;
	requests: string[];
	headers: Headers[];
} {
	const requests: string[] = [];
	const headers: Headers[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			requests.push(request.url);
			headers.push(request.headers);
			return handler(request);
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, requests, headers };
}

interface ScriptedPrompt {
	selector?: string;
	input?: string;
	confirm?: boolean;
	custom?: string[];
}

interface FakeContext {
	answers: ScriptedPrompt[];
	selectorTitles: string[];
	inputCalls: Array<{ title: string; placeholder?: string; dialogOptions?: DialogOptions }>;
	statuses: string[];
	warnings: string[];
	errors: string[];
	commandMessages: string[];
	refreshes: number;
	ctx: InteractiveModeContext;
}

function fakeContext(configPath: string, answers: ScriptedPrompt[]): FakeContext {
	const state: FakeContext = {
		answers: [...answers],
		selectorTitles: [],
		inputCalls: [],
		statuses: [],
		warnings: [],
		errors: [],
		commandMessages: [],
		refreshes: 0,
		ctx: undefined as unknown as InteractiveModeContext,
	};
	const next = () => state.answers.shift() ?? {};
	state.ctx = {
		session: {
			modelRegistry: {
				modelsConfigPath: () => configPath,
				refresh: async () => {
					state.refreshes++;
				},
			},
		},
		statusLine: { refresh: () => {} },
		showHookSelector: async (title: string, options: string[]) => {
			state.selectorTitles.push(title);
			const answer = next().selector;
			if (answer !== undefined && !options.includes(answer)) {
				throw new Error(`Unexpected selector answer "${answer}" for "${title}"; options: ${options.join(" | ")}`);
			}
			return answer;
		},
		showHookInput: async (title: string, placeholder?: string, dialogOptions?: DialogOptions) => {
			state.inputCalls.push({ title, placeholder, dialogOptions });
			return next().input;
		},
		showHookConfirm: async () => next().confirm ?? false,
		showHookCustom: async <T>(
			factory: (ui: unknown, theme: unknown, keybindings: unknown, done: (value: T) => void) => unknown,
		): Promise<T> => {
			const chosen = next().custom;
			let result!: T;
			const fakeTheme = new Proxy({}, { get: () => (_style: string, text: string) => text });
			const view = factory({ requestRender: () => {} }, fakeTheme, {}, value => {
				result = value;
			}) as { render(width: number): string[]; handleInput(data: string): void };
			expect(view.render(40).join("\n")).not.toContain("\x1b");
			if (chosen) {
				view.handleInput("a");
				view.handleInput("\r");
			} else {
				view.handleInput("\x1b");
			}
			return result;
		},
		showStatus: (text: string) => state.statuses.push(text),
		showWarning: (text: string) => state.warnings.push(text),
		showError: (text: string) => state.errors.push(text),
		presentCommandOutput: (factory: () => unknown) => {
			factory();
			state.commandMessages.push("deferred command output");
		},
	} as unknown as InteractiveModeContext;
	return state;
}

const SEEDED_PROVIDER = `providers:
  acme:
    baseUrl: https://acme.example.test/v1
    api: anthropic-messages
    apiKey: sk-saved-secret
    auth: apiKey
    models:
      - id: test-model
        name: Friendly Name
        api: anthropic-messages
        baseUrl: https://per-model.example.test
        headers:
          x-custom: keep-me
        reasoning: true
        input: [text, image]
        contextWindow: 128000
        maxContextWindow: 128000
        maxTokens: 16384
        cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 }
`;

describe("/custom-model command", () => {
	it("dispatches the bare menu's Limits entry and refuses a config-invalid limit", async () => {
		const file = tempModelFile(SEEDED_PROVIDER);
		const original = fs.readFileSync(file, "utf8");
		const fake = fakeContext(file, [
			{ selector: "Edit model limits (context window / max output)…" },
			{ selector: "acme" },
			{ selector: "test-model" },
			{ selector: "200K (200000)" },
			{ selector: "Keep current (16K = 16384)" },
		]);
		await runCustomModelCommand(fake.ctx, "");
		expect(fake.errors.join("\n")).toContain("Refusing to write invalid");
		expect(fs.readFileSync(file, "utf8")).toBe(original);
		expect(fake.inputCalls).toHaveLength(0);
	});

	it("uses masked secret input, resolves env keys, saves explicit auth, and preserves saved model fields", async () => {
		const endpoint = localEndpoint(() =>
			Response.json({ data: [{ id: "test-model" }] }, { headers: { "content-type": "application/json" } }),
		);
		const file = tempModelFile(SEEDED_PROVIDER);
		process.env.OMP_CUSTOM_MODEL_TEST_KEY = "sk-from-env";
		try {
			const fake = fakeContext(file, [
				{ selector: "Anthropic Messages API (Claude and compatible proxies)  (current)" },
				{ input: endpoint.url },
				{ input: "OMP_CUSTOM_MODEL_TEST_KEY" }, // secret env name, resolved for the probe
				{ custom: ["test-model"] },
				{ selector: "Text only, no reasoning" },
				{ selector: "Use detected / default (128K = 128000)" },
				{ selector: "Use detected / default (16K = 16384)" },
			]);
			await runCustomModelCommand(fake.ctx, "edit acme");
			expect(fake.errors).toEqual([]);
			const keyCall = fake.inputCalls.find(call => call.title.startsWith("API key"));
			expect(keyCall?.dialogOptions?.secret).toBe(true);
			expect(keyCall?.title).not.toContain("sk-saved-secret");
			expect(keyCall?.placeholder).not.toContain("sk-saved-secret");
			expect(endpoint.requests).toEqual([`${endpoint.url}/v1/models`]);
			expect(endpoint.headers[0]?.get("x-api-key")).toBe("sk-from-env");
			const saved = listCustomProviders(file).acme!;
			expect(saved.auth).toBe("apiKey");
			expect(saved.apiKey).toBe("OMP_CUSTOM_MODEL_TEST_KEY");
			expect(saved.models?.[0]).toMatchObject({
				id: "test-model",
				name: "Friendly Name",
				api: "anthropic-messages",
				baseUrl: "https://per-model.example.test",
				headers: { "x-custom": "keep-me" },
				cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
				reasoning: false,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: 16384,
			});
		} finally {
			delete process.env.OMP_CUSTOM_MODEL_TEST_KEY;
		}
	});

	it("requires an explicit credential choice before probing a changed origin", async () => {
		const endpoint = localEndpoint(() => Response.json({ data: [{ id: "new-model" }] }));
		const file = tempModelFile(SEEDED_PROVIDER);
		const original = fs.readFileSync(file, "utf8");
		const fake = fakeContext(file, [
			{ selector: "Anthropic Messages API (Claude and compatible proxies)  (current)" },
			{ input: endpoint.url },
			{ input: "" }, // leave key blank, so saved key would be reused without consent
			{ selector: undefined }, // cancel the explicit credential choice
		]);
		await runCustomModelCommand(fake.ctx, "edit acme");
		expect(endpoint.requests).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe(original);
		expect(fake.selectorTitles.at(-1)).toContain("Choose credentials before probing");
	});

	it("sends /custom-model list through the command output path", async () => {
		const file = tempModelFile(SEEDED_PROVIDER);
		const fake = fakeContext(file, []);
		await runCustomModelCommand(fake.ctx, "list");
		expect(fake.commandMessages).toHaveLength(1);
		expect(fake.statuses).toEqual([]);
		expect(Object.keys(listCustomProviders(file))).toEqual(["acme"]);
	});
});
