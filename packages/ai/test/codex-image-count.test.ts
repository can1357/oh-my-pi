import { expect, it } from "bun:test";
import { generateHostedImage } from "../src/images/openai-hosted";
import { createCodexTestModel, createCodexTestToken } from "./helpers/tai5";

// The image tool takes no count, so on a ChatGPT login only the instructions carry it.
it.each([
	[undefined, "exactly once, then stop"],
	[1, "exactly once, then stop"],
	[3, "3 times, one image per call, then stop"],
])("asks a ChatGPT login for the number of pictures requested (%p)", async (count, expected) => {
	let instructions: unknown;
	const model = createCodexTestModel();
	const request = generateHostedImage(
		model,
		{ prompt: "a red teapot", count },
		{
			apiKey: createCodexTestToken(),
			carrier: model,
			fetch: async (_url, init) => {
				instructions = JSON.parse(String(init?.body)).instructions;
				return new Response("{}", { status: 400 });
			},
		},
	);
	await expect(request).rejects.toThrow("400");
	expect(instructions).toContain(`Call the image tool ${expected}.`);
});
