import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { commandCodeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";

/** Discover a vision-capable chat model with a reasoning switch but no effort levels. */
export async function toggleOnlyVisionModel(): Promise<Model> {
	const row = { id: "Qwen/Qwen3.8-Max", reasoning: true, attachment: true, context_length: 128_000 };
	const discovery = commandCodeModelManagerOptions({ fetch: async () => Response.json({ data: [row] }) });
	const specs = await discovery.fetchDynamicModels!();
	return buildModel(specs!.find(spec => spec.id === row.id)!);
}

/** Select a bundled chat model by behavior so tests survive catalog roster changes. */
export function getTestModel(provider: GeneratedProvider, matches?: (model: Model) => boolean): Model {
	const model = getBundledModels(provider).find(
		candidate => modelKind(candidate) === "chat" && (matches === undefined || matches(candidate)),
	);
	if (!model) throw new Error(`No bundled chat model matches the ${provider} test fixture`);
	return model;
}
