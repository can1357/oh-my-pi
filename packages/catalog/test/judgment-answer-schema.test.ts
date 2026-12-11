import { expect, test } from "bun:test";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const answerSchema = (model: Parameters<typeof resolveCatalogPolicy>[0]) =>
	resolveCatalogPolicy(model).judgmentAnswerSchema === true;

test("judgment-answer-schema is enabled only on Claude Haiku 5.5", () => {
	expect(answerSchema(getBundledModel("anthropic", "claude-haiku-5-5")!)).toBe(true);
	expect(answerSchema(getBundledModel("anthropic", "claude-opus-5-5")!)).toBe(false);
	expect(answerSchema(getBundledModel("anthropic", "claude-sonnet-5-5")!)).toBe(false);
	expect(answerSchema(getBundledModel("groq", "deepseek-r1-distill-llama-70b")!)).toBe(false);
});
