import { expect, it } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import {
	bedrockTestModel,
	BEDROCK_TEST_CONTEXT,
	type BedrockCapture,
	capturingBedrockFetch,
	withSkippedBedrockAuth,
} from "./helpers/bedrock-stream";

async function headers(call?: Record<string, string>, configured?: Record<string, string>, simple = false) {
	const seen: BedrockCapture = {};
	await withSkippedBedrockAuth(async () => {
		const model = bedrockTestModel({ headers: configured });
		const options = { fetch: capturingBedrockFetch(seen), headers: call };
		await (
			simple
				? streamSimple(model, BEDROCK_TEST_CONTEXT, options)
				: streamBedrock(model, BEDROCK_TEST_CONTEXT, { region: "us-east-1", ...options })
		).result();
	});
	if (!seen.headers) throw new Error("Bedrock did not send signed headers");
	return seen.headers;
}

it("forwards ordinary caller headers but never lets callers supply SigV4's own", async () => {
	const forbidden = {
		host: "evil.example.com",
		"x-amz-date": "19700101T000000Z",
		"x-amz-content-sha256": "deadbeef",
		"x-amz-security-token": "forged",
	};
	const sent = await headers({ ...forbidden, "x-trace": "kept" });
	expect(sent["x-trace"]).toBe("kept");
	for (const [key, value] of Object.entries(forbidden)) expect(sent[key]).not.toBe(value);
	expect(sent.authorization ?? sent.Authorization).toContain("AWS4-HMAC-SHA256");
});

it.each(["per-call", "model"] as const)(
	"filters differently cased reserved %s headers before signing",
	async origin => {
		const spoofed = {
			"Content-Type": "text/plain",
			Accept: "text/plain",
			Host: "evil.example.com",
			"Content-Length": "999",
			"X-Trace": "kept",
		};
		const sent = await (origin === "model" ? headers(undefined, spoofed) : headers(spoofed));
		const names = Object.keys(sent).map(name => name.toLowerCase());
		for (const field of ["content-type", "accept", "host", "content-length"])
			expect(names.filter(name => name === field).length).toBeLessThanOrEqual(1);
		expect(sent["content-type"]).toBe("application/json");
		expect(sent.host).toBe("bedrock-runtime.us-east-1.amazonaws.com");
		expect(sent["x-trace"]).toBe("kept");
	},
);

it("uses the shared UA unless the caller supplies one, including through streamSimple", async () => {
	expect((await headers())["user-agent"]).toBe(USER_AGENT);
	const sent = await headers({ "user-agent": "from-caller" }, { "User-Agent": "from-model", "X-Model": "m" });
	expect(Object.keys(sent).filter(name => name.toLowerCase() === "user-agent")).toHaveLength(1);
	expect(sent["user-agent"]).toBe("from-caller");
	expect(sent["x-model"]).toBe("m");
	expect((await headers({ "User-Agent": "from-options" }, undefined, true))["user-agent"]).toBe("from-options");
});
