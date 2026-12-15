import { describe, expect, test } from "bun:test";
import { resolveCascade } from "../src/compat/cascade";
import { resolveCatalogPolicy } from "../src/compat/catalog-policy";
import { Effort } from "../src/effort";
import { getBundledModel } from "../src/models";

const bundled = (provider: "deepseek" | "fireworks", id: string) => getBundledModel<"openai-completions">(provider, id);

/**
 * DeepSeek V4.1 Flash is natively multimodal (vision encoder + projector,
 * image-text pre-training) but its release id carries no `vision` token, and
 * the deepseek class default strips image inputs.
 */
describe("DeepSeek V4.1 Flash", () => {
	test("the bundled native row accepts image input", () => {
		const model = bundled("deepseek", "deepseek-flash");
		expect(model.reasoning).toBe(true);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.compat.stripImageInput).toBe(false);
		expect(model.identity).toMatchObject({ class: "deepseek", family: "flash" });
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
	});

	test.each([
		["deepseek", "deepseek-flash"],
		["deepseek", "deepseek-v4-flash"],
		["deepseek", "deepseek-v4-flash-vision-exp"],
		["opencode-go", "deepseek-v4.1-flash"],
	])("%s/%s identifies the 1214 snapshot", (provider, id) => {
		expect(getBundledModel(provider, id).identity.logicalId).toBe("deepseek-v4.1-flash-1214");
	});

	test.each(["1017", "1214"])("Vercel keeps Flash %s independently selectable", date => {
		const id = `deepseek/deepseek-v4.1-flash-${date}`;
		const model = getBundledModel("vercel-ai-gateway", id);
		expect(model.requestModelId ?? model.id).toBe(id);
		expect(model.identity).toMatchObject({ class: "deepseek", family: "flash", revision: "4.1.0" });
	});

	test("the exemption follows DeepSeek's alias routing, not the retired id", () => {
		// DeepSeek's API serves the retired `deepseek-v4-flash` id with V4.1 Flash.
		expect(bundled("deepseek", "deepseek-v4-flash").compat.stripImageInput).toBe(false);
		// Hosts serving the same id still run text-only V4.0 Flash weights.
		expect(bundled("fireworks", "deepseek-v4-flash").compat.stripImageInput).toBe(true);
		expect(bundled("deepseek", "deepseek-v4-pro").compat.stripImageInput).toBe(true);
	});

	test("DeepSeek's V4.0 Flash aliases read a snapcompact archive as text, as V4.1 Flash does", () => {
		const textArchive = (provider: "deepseek" | "fireworks", id: string) =>
			resolveCatalogPolicy(bundled(provider, id)).snapcompactTextArchive;
		expect(textArchive("deepseek", "deepseek-v4-flash")).toBe(true);
		expect(textArchive("deepseek", "deepseek-v4-flash-vision-exp")).toBe(true);
		// The same id on a host still serving V4.0 Flash weights.
		expect(textArchive("fireworks", "deepseek-v4-flash")).toBeUndefined();
	});

	test("publisher-namespaced ids keep the exemption", () => {
		// Gateways that resell the upstream prefix its namespace onto the id, so
		// the carve-out has to key on the release name rather than the exact id.
		const stripImageInput = (model: string) =>
			resolveCascade({
				provider: "omni",
				api: "openai-completions",
				class: "deepseek",
				family: "flash",
				model,
				reasoning: true,
			}).wire.stripImageInput;

		expect(stripImageInput("ds/deepseek-flash")).toBe(false);
		expect(stripImageInput("deepseek/deepseek-flash")).toBe(false);
		// Namespacing must not turn into suffix matching: the retired V4 reseller
		// id still ends in `-v4` and stays text-only.
		expect(stripImageInput("deepseek-flash-v4")).toBe(true);
	});
});
