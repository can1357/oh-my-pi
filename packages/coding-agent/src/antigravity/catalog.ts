import type { Api, Effort as EffortType, Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { ensureAccounts } from "./accounts";
import { runAgy } from "./cli";

export const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const levels: EffortType[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];

const seedModelsById = new Map(
	seedModels<"antigravity-acp">("antigravity")
		.map(spec => buildModel(spec))
		.map(model => [model.id, model] as const),
);

function providerModel(model: Model<Api>): ProviderModelConfig {
	const input = model.input.filter(
		(value): value is "text" | "image" | "audio" => value === "text" || value === "image" || value === "audio",
	);
	return {
		id: model.id,
		name: model.name,
		kind: model.kind,
		input,
		cost: {
			input: model.cost.input,
			output: model.cost.output,
			cacheRead: model.cost.cacheRead,
			cacheWrite: model.cost.cacheWrite,
		},
		contextWindow: model.contextWindow ?? 0,
		maxTokens: model.maxTokens ?? 0,
		reasoning: model.reasoning,
		...(model.thinking ? { thinking: model.thinking } : {}),
	};
}

const imageSeed = Array.from(seedModelsById.values()).find(
	model => model.kind === "image" && model.id === model.imageModel,
);
if (!imageSeed?.requestModelId || !seedModelsById.has(imageSeed.requestModelId)) {
	throw new Error("The Antigravity catalog needs an image model and its chat driver.");
}
export const imageModel = imageSeed.id;
export const imageChatModel = imageSeed.requestModelId;
export const models: ProviderModelConfig[] = [{ ...providerModel(imageSeed), api: "antigravity-acp" }];

const offlineChatModels: ProviderModelConfig[] = Array.from(seedModelsById.values())
	.filter(model => model.kind !== "image")
	.map(providerModel);

function fallbackModel(
	id: string,
	name: string,
	level?: EffortType,
	efforts = levels.slice(0, 3),
): ProviderModelConfig {
	return {
		id,
		name,
		input: ["text"],
		cost,
		contextWindow: 0,
		maxTokens: 0,
		reasoning: Boolean(level),
		...(level ? { thinking: { mode: "effort", defaultLevel: level, efforts } } : {}),
	};
}

export function parseAgyModelList(stdout: string): ProviderModelConfig[] {
	const rows: { slug: string; label: string; effort?: EffortType }[] = [];
	for (const line of Bun.stripANSI(stdout).split(/\r?\n/)) {
		const match = /^([\w.-]+)(?:\t+| {2,})(.+?)\s*$/.exec(line);
		if (!match) continue;
		const [, slug, label] = match;
		if (slug === imageModel) continue;
		const effort = levels.find(level => slug.endsWith(`-${level}`) && label.toLowerCase().endsWith(`(${level})`));
		rows.push({ slug, label, ...(effort ? { effort } : {}) });
	}
	if (!rows.length) throw new Error("Could not parse the agy model list.");

	const families = new Map<string, typeof rows>();
	for (const row of rows) {
		const base = row.effort ? row.slug.slice(0, -row.effort.length - 1) : row.slug;
		const family = families.get(base);
		if (family) family.push(row);
		else families.set(base, [row]);
	}

	const parsed: ProviderModelConfig[] = [];
	for (const [base, family] of families) {
		const available = levels.filter(level => family.some(row => row.effort === level));
		if (available.length > 1) {
			const seed = seedModelsById.get(base);
			const name = seed?.name ?? family[0]!.label.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)$/i, "").trimEnd();
			const configured = seed ? providerModel(seed) : fallbackModel(base, name);
			const preferred = seed?.thinking?.defaultLevel;
			const level = preferred && available.includes(preferred) ? preferred : available[0];
			parsed.push({
				...configured,
				id: base,
				name,
				reasoning: true,
				thinking: { mode: "effort", defaultLevel: level, efforts: available },
			});
			continue;
		}
		for (const row of family) {
			const exact = seedModelsById.get(row.slug);
			if (exact) {
				parsed.push(providerModel(exact));
				continue;
			}
			const baseSeed = seedModelsById.get(base);
			if (baseSeed && row.slug === baseSeed.id) {
				parsed.push(providerModel(baseSeed));
			} else if (baseSeed) {
				parsed.push({
					...providerModel(baseSeed),
					id: row.slug,
					name: row.label,
					reasoning: false,
					thinking: undefined,
				});
			} else {
				parsed.push(fallbackModel(row.slug, row.label));
			}
		}
	}
	return parsed;
}

export async function fetchDynamicModels(): Promise<ProviderModelConfig[]> {
	try {
		const accounts = await ensureAccounts();
		const account = accounts[0];
		const result = await runAgy(["models"], { home: account?.home, timeout: 10_000 });
		if (result.code !== 0) throw new Error("Could not list agy models. Check agy login --status.");
		return parseAgyModelList(result.stdout);
	} catch {
		return offlineChatModels;
	}
}
