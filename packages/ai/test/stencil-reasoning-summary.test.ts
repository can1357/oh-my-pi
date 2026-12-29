import { expect, test } from "bun:test";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { userContext } from "./helpers/uai9";

const context: Context = userContext("hello");

// GPT reasoning summaries come back sparse under `auto`; Stencil's Responses-wire models ask for `detailed`
// unless the caller names a level.
test("Stencil GPT models request detailed reasoning summaries by default", () => {
	const astra = getBundledModel<"openai-responses">("stencil", "openai/gpt-6.3-astra");

	expect(buildParams(astra, context, { reasoning: Effort.High }, undefined).params.reasoning?.summary).toBe(
		"detailed",
	);
	expect(
		buildParams(astra, context, { reasoning: Effort.High, reasoningSummary: "auto" }, undefined).params.reasoning
			?.summary,
	).toBe("auto");
});
