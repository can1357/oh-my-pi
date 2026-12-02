import { expect, test } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "./helpers";
import { testModel, userMessage } from "./helpers/uai7";
import { capturePayload } from "./helpers/uai8";

type CachePoint = { cachePoint: { type: "default"; ttl?: "1h" } };
type Block = { text: string } | CachePoint;
type Payload = { system?: Block[]; messages: { role: string; content: Block[] }[] };
const context = { systemPrompt: ["Use concise answers."], messages: [userMessage("What is the answer?")] };
const haiku = "anthropic.claude-haiku-4-5-20251001-v1:0";
const checkpoint: CachePoint = { cachePoint: { type: "default" } };
const longPoint: CachePoint = { cachePoint: { type: "default", ttl: "1h" } };

function model(id: string): Model<"bedrock-converse-stream"> {
	return testModel({
		id,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	});
}

function capture(
	bedrockModel: Model<"bedrock-converse-stream">,
	cacheRetention: "short" | "long" = "long",
): Promise<Payload> {
	return capturePayload(streamBedrock, bedrockModel, context, { bearerToken: "test-token", cacheRetention });
}

function expectLocations(payload: Payload, system?: CachePoint, message?: CachePoint) {
	expect(payload.system).toEqual([{ text: "Use concise answers." }, ...(system ? [system] : [])]);
	expect(payload.messages).toEqual([
		{ role: "user", content: [{ text: "What is the answer?" }, ...(message ? [message] : [])] },
	]);
}

test.each([
	["anthropic.claude-opus-4-6-v1", "long", checkpoint],
	["us.anthropic.claude-opus-4-8", "long", longPoint],
	[haiku, "long", longPoint],
	[haiku, "short", checkpoint],
	["amazon.nova-premier-v1:0", "long", checkpoint],
	...(["", "us.", "eu.", "jp.", "global."] as const).map(
		prefix => [`${prefix}amazon.nova-2-lite-v1:0`, "long", checkpoint] as const,
	),
] as const)("puts checkpoints at both wire locations for %s with %s retention", async (id, retention, point) => {
	expectLocations(await capture(model(id), retention), point, point);
});

test.each([
	"us.amazon.nova-lite-v1:0",
	"us.amazon.nova-micro-v1:0",
	"us.amazon.nova-pro-v1:0",
	"us.amazon.nova-premier-v1:0",
	"global.amazon.nova-2-lite-v1:0",
])("uses default retention for bundled Nova %s", async id => {
	expectLocations(
		await capture(getBundledModel<"bedrock-converse-stream">("amazon-bedrock", id)),
		checkpoint,
		checkpoint,
	);
});

test.each([
	"amazon.nova-lite-v1:1",
	"amazon.nova-micro-v1:1",
	"amazon.nova-pro-v1:1",
	"amazon.nova-premier-v1:1",
	"amazon.nova-2-lite-v1:1",
	"global.amazon.nova-2-lite-v1:1",
	"global.amazon.nova-2-lite-v2:0",
	"us.amazon.nova-2-lite-v1:0-preview",
	"us.amazon.nova-unknown-v1:0",
])("omits checkpoints for unknown model %s", async id => {
	expectLocations(await capture(model(id)));
});

test.each([
	[0, undefined],
	[1, longPoint],
] as const)("honors a checkpoint cap of %d, prioritizing the user turn", async (cap, point) => {
	const base = model(haiku);
	expectLocations(
		await capture({ ...base, compat: { ...base.compat, promptCacheMaximumCheckpoints: cap } }),
		undefined,
		point,
	);
});

test("forces opaque profiles to default checkpoints without granting 1h retention", async () => {
	await withEnv({ AWS_BEDROCK_FORCE_CACHE: "1" }, async () => {
		const payload = await capture(
			model("arn:aws:bedrock:us-east-1:1234567890:application-inference-profile/opaque-profile"),
		);
		expectLocations(payload, checkpoint, checkpoint);
	});
});
