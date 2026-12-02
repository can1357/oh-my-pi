import { expect, it } from "bun:test";
import { transformRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import { createCodexModel } from "./helpers";

it.each([[["foo"]], [["foo", "reasoning.encrypted_content"]]])(
	"keeps a custom include and adds reasoning.encrypted_content exactly once (%j)",
	async include => {
		const model = createCodexModel("gpt-5.1-codex");
		const transformed = await transformRequestBody({ model: model.id }, model, { include });
		expect(transformed.include).toEqual(["foo", "reasoning.encrypted_content"]);
	},
);
