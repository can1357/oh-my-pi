import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	metaModelManagerOptions,
	museCodeModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const max = [...efforts, Effort.Max];
const spark = "muse-spark-1.3";
const contributor = `${spark}-contributor`;
const sparkPrice = { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 };
const contributorPrice = { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 };
const features = { reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 131_072 };

function roster(ids: string[], subscription = false) {
	const calls: Headers[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		calls.push(new Headers(init?.headers));
		return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model" })) });
	};
	const options = subscription
		? museCodeModelManagerOptions({ apiKey: "LLM|subscription-key", fetch })
		: metaModelManagerOptions({ apiKey: "meta-key", fetch });
	return { calls, options };
}

test("fills sparse Meta discovery rows using the seed or unseeded lineage and excludes non-chat SKUs", async () => {
	const { options } = roster([
		spark,
		contributor,
		"muse-spark-1.4",
		"muse-spark-1.4-contributor",
		"muse-spark-2.0.1",
		"muse-image-1.0",
	]);
	const specs = await options.fetchDynamicModels?.();
	const get = (id: string) => {
		const spec = specs?.find(candidate => candidate.id === id);
		if (!spec) throw new Error(`Meta did not discover ${id}`);
		return spec;
	};
	expect(get(spark)).toMatchObject({
		...features,
		name: "Muse Spark 1.3",
		thinking: { mode: "effort", efforts: max },
	});
	expect(get(contributor)).toMatchObject({
		name: "Muse Spark 1.3 (C)",
		cost: contributorPrice,
		thinking: { mode: "effort", efforts: max },
	});
	expect(buildModel(get("muse-spark-1.4"))).toMatchObject({
		...features,
		name: "Muse Spark 1.4",
		cost: sparkPrice,
		thinking: { mode: "effort", efforts },
	});
	expect(buildModel(get("muse-spark-1.4-contributor"))).toMatchObject({
		name: "Muse Spark 1.4 (C)",
		cost: contributorPrice,
		thinking: { mode: "effort", efforts },
	});
	expect(buildModel(get("muse-spark-2.0.1"))).toMatchObject({ name: "Muse Spark 2.0.1", reasoning: true });
	expect(specs?.some(spec => spec.id === "muse-image-1.0")).toBe(false);
});

test("authenticates authoritative Muse Code discovery and prices each Wonder tier", async () => {
	const ids = [
		spark,
		"muse-wonder-1.0",
		"muse-wonder-1.0-contributor",
		"muse-wonder-full-1.0",
		"muse-wonder-full-1.0-contributor",
	];
	const { calls, options } = roster([...ids, "muse-voice-1.0", "muse-image-1.0"], true);
	const models = (await options.fetchDynamicModels?.())?.map(buildModel);
	expect(options.dynamicModelsAuthoritative).toBe(true);
	expect(calls.map(headers => [headers.get("authorization"), headers.get("x-api-version")])).toEqual([
		["Bearer LLM|subscription-key", "1.0.0"],
	]);
	expect(models?.map(model => model.id).sort()).toEqual([...ids].sort());
	for (const id of ids) {
		const cost =
			id === spark
				? sparkPrice
				: id.endsWith("-contributor")
					? { input: 1.6, output: 8, cacheRead: 0.08, cacheWrite: 0 }
					: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
		expect(models?.find(model => model.id === id)).toMatchObject({
			provider: "muse-code",
			cost,
			reasoning: true,
			thinking: { efforts: max },
		});
	}
});

test.each(["muse-code", "meta"] as const)(
	"bakes effort and tool presentation into offline %s rows and their live rebuilds",
	provider => {
		const expected = provider === "muse-code" ? "compact" : undefined;
		for (const id of ["muse-spark-1.2", spark, contributor]) {
			const model = getBundledModel(provider, id);
			expect(model.thinking?.efforts).toEqual(id === "muse-spark-1.2" ? efforts : max);
			expect(model.editPromptVariant).toBe(expected);
			expect(model.applyPatchToolType).toBeUndefined();
		}
		const spec = seedModels<"openai-responses">(provider).find(model => model.id === contributor);
		if (!spec) throw new Error(`Missing ${provider} contributor seed`);
		const rebuilt = buildModel(spec);
		expect(rebuilt.editPromptVariant).toBe(expected);
		expect(rebuilt.applyPatchToolType).toBeUndefined();
	},
);

test.each(["meta", "muse-code"] as const)(
	"resolves Muse Ember 1.1 on %s with its published limits and flat pricing",
	async provider => {
		const expected = {
			name: "Muse Ember 1.1",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_048_576,
			maxTokens: 524_288,
			thinking: { mode: "effort", efforts: max },
			cost: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
		};
		const bundled = getBundledModel(provider, "muse-ember-1.1");
		expect(bundled).toMatchObject(expected);
		expect(bundled.cost.longContext).toBeUndefined();

		const { options } = roster(["muse-ember-1.1"], provider === "muse-code");
		const discovered = (await options.fetchDynamicModels?.())?.find(model => model.id === "muse-ember-1.1");
		if (!discovered) throw new Error(`${provider} did not discover Muse Ember 1.1`);
		const model = buildModel(discovered);
		expect(model).toMatchObject(expected);
		expect(model.cost.longContext).toBeUndefined();
	},
);
