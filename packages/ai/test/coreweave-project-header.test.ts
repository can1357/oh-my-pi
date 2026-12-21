import { expect, test } from "bun:test";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "./helpers";
import { chatSse, recordingFetch } from "./helpers/tai12";
import { userMessage } from "./helpers/uai7";

const model = getBundledModel<"openai-completions">("coreweave", "zai-org/GLM-5.2");
const apiKey = "coreweave-key";
const team = { COREWEAVE_PROJECT: "team/project" };
const fallback = { WANDB_ENTITY: "wandb-team", WANDB_PROJECT: "inference-project" };
const cleanEnv = {
	COREWEAVE_PROJECT: undefined,
	WANDB_INFERENCE_PROJECT: undefined,
	WANDB_ENTITY: undefined,
	WANDB_PROJECT: undefined,
};

test.each([
	["configured project", team, undefined, "team/project", undefined],
	["W&B fallback", fallback, undefined, "wandb-team/inference-project", undefined],
	["explicit project", team, "explicit/team", undefined, "explicit/team"],
	["blank explicit project", team, "   ", "team/project", undefined],
] as const)("resolves the CoreWeave header for %s", async (_case, env, header, canonical, explicit) => {
	await withEnv({ ...cleanEnv, ...env }, () => {
		const { headers } = resolveOpenAIRequestSetup(model, {
			apiKey,
			messages: [],
			extraHeaders: header === undefined ? undefined : { "openai-project": header },
		});
		expect<string | undefined>(headers["OpenAI-Project"]).toBe(canonical);
		expect<string | undefined>(headers["openai-project"]).toBe(explicit);
	});
});

test("serializes exactly one project header when a blank override is present", async () => {
	await withEnv({ ...cleanEnv, ...team }, async () => {
		let headers: Headers | undefined;
		const { fetch } = recordingFetch((_url, init) => {
			headers = new Headers(init?.headers);
			return chatSse();
		});
		await completeSimple(
			model,
			{ messages: [userMessage("hi")] },
			{ apiKey, fetch, headers: { "openai-project": "   " } },
		);
		expect(headers?.get("OpenAI-Project")).toBe("team/project");
	});
});
