import { expect, it } from "bun:test";
import { streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import { GetUserJwtResponseSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { modelFixture, userContext } from "./helpers/uai9";

it("reports an oversized Connect frame in both the error event and final result without waiting for its body (#4228)", async () => {
	const model = modelFixture({
		id: "devin-test",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://server.codeium.com",
	});
	const auth = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
	const header = Buffer.alloc(5);
	header.writeUInt32BE(32 * 1024 * 1024, 1);
	const stream = streamDevin(model, userContext("hi"), {
		apiKey: "token",
		fetch: async input =>
			String(input).includes("GetUserJwt")
				? new Response(auth)
				: new Response(new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(header) })),
	});
	const events = await Array.fromAsync(stream);
	const terminal = events.at(-1);
	const result = await stream.result();
	expect(terminal).toMatchObject({ type: "error", error: { stopReason: "error", errorMessage: result.errorMessage } });
	expect(result.errorMessage).toContain("Devin Connect frame length");
	expect(result.errorMessage).toContain("33554432");
	expect(result.errorMessage).toContain("16777216");
});
