import { afterAll, beforeAll, expect, it } from "bun:test";
import { configureCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureRequest } from "./helpers/tai4";

beforeAll(() => configureCredentialRedaction(true));
afterAll(() => configureCredentialRedaction(false));

const bundled = (id: string) => getBundledModel("openai", id) as Model<"openai-responses">;
const onProxy = (model: Model<"openai-responses">, compat = model.compatConfig): Model<"openai-responses"> =>
	buildModel({
		...model,
		baseUrl: "https://proxy.example.com/v1",
		compat,
	} as ModelSpec<"openai-responses">);
const DEVELOPER = [
	{ role: "developer", content: "First." },
	{ role: "developer", content: "Second." },
];

it.each([
	[
		"non-reasoning joins prompts into instructions",
		bundled("gpt-4o-mini"),
		["Primary.", "Secondary."],
		"Primary.\n\nSecondary.",
		[],
	],
	[
		"instructions redact credentials",
		bundled("gpt-4o-mini"),
		["Token: gho_************************************"],
		"Token: [github_token_redacted]",
		[],
	],
	["no system prompt omits instructions", bundled("gpt-4o-mini"), undefined, undefined, []],
	["reasoning on api.openai.com uses developer role", bundled("o4-mini"), ["First.", "Second."], undefined, DEVELOPER],
	["reasoning on a proxy uses instructions", onProxy(bundled("o4-mini")), ["Proxy prompt."], "Proxy prompt.", []],
	[
		"a collapsed gpt-52-codex ID does not opt into the GPT-6.2 cache rule",
		onProxy({ ...bundled("gpt-5.2-codex"), id: "gpt-52-codex" }),
		["Proxy prompt."],
		"Proxy prompt.",
		[],
	],
	// GPT-6.2 bills `instructions` at the full input rate every turn (openai/codex#62312).
	[
		"GPT-6.2 on a proxy uses developer role",
		onProxy(bundled("gpt-6.2-sol")),
		["First.", "Second."],
		undefined,
		DEVELOPER,
	],
	[
		"GPT-6.3 Astra on a proxy uses cacheable developer messages",
		onProxy(bundled("gpt-6.3-astra")),
		["First.", "Second."],
		undefined,
		DEVELOPER,
	],
	// Discovery seeds `supportsDeveloperRole: false` on proxies it cannot vouch for (LiteLLM);
	// that default must not send the uncached field.
	[
		"GPT-6.2 keeps developer messages when discovery defaults the developer role off",
		onProxy(bundled("gpt-6.2-sol"), { supportsDeveloperRole: false }),
		["First.", "Second."],
		undefined,
		DEVELOPER,
	],
	[
		"a proxy opts GPT-6.3 Astra out with uncachedInstructions: false",
		onProxy(bundled("gpt-6.3-astra"), { uncachedInstructions: false }),
		["First.", "Second."],
		"First.\n\nSecond.",
		[],
	],
] as const)("%s", async (_label, model, systemPrompt, instructions, roleMessages) => {
	const body = await captureRequest(model, {
		systemPrompt: systemPrompt && [...systemPrompt],
		messages: [{ role: "user", content: "hi", timestamp: 1 }],
	});
	expect(body.instructions).toBe(instructions);
	const input = body.input as Array<{ role?: string }>;
	if (roleMessages.length) expect<unknown[]>(input.slice(0, roleMessages.length)).toEqual([...roleMessages]);
	expect<unknown[]>(input.filter(item => item.role === "developer" || item.role === "system")).toEqual([
		...roleMessages,
	]);
});
