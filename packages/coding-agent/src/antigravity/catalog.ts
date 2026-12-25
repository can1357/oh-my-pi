import type { Api, Effort as EffortType, Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import { type AgyAccount, loadAccounts } from "./accounts";
import { runAgy } from "./cli";

export const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const levels: EffortType[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const MODEL_DEADLINE_MS = 10_000;
const MODEL_CACHE_MS = 30_000;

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

interface ModelRow {
	slug: string;
	label: string;
	base: string;
	effort?: EffortType;
}

function parseRows(stdout: string): ModelRow[] {
	const rows: ModelRow[] = [];
	for (const line of Bun.stripANSI(stdout).split(/\r?\n/)) {
		const match = /^([\w.-]+)(?:\t+| {2,})(.+?)\s*$/.exec(line);
		if (!match) continue;
		const [, slug, label] = match;
		if (slug === imageModel) continue;
		const effort = seedModelsById.has(slug)
			? undefined
			: levels.find(level => slug.endsWith(`-${level}`) && label.toLowerCase().endsWith(`(${level})`));
		const base = effort ? slug.slice(0, -effort.length - 1) : slug;
		rows.push({ slug, label, base, effort });
	}
	if (!rows.length) throw new Error("Could not parse the agy model list.");
	return rows;
}

function catalogModels(rows: ModelRow[]): ProviderModelConfig[] {
	const families = new Map<string, ModelRow[]>();
	for (const row of rows) {
		const family = families.get(row.base);
		if (!family) families.set(row.base, [row]);
		else if (!family.some(item => item.slug === row.slug)) family.push(row);
	}

	const parsed: ProviderModelConfig[] = [];
	for (const [base, family] of families) {
		const seed = seedModelsById.get(base);
		const configured: ProviderModelConfig = seed
			? providerModel(seed)
			: {
					id: base,
					name: family[0]!.label,
					input: ["text"],
					cost,
					contextWindow: 0,
					maxTokens: 0,
					reasoning: false,
				};
		const available = levels.filter(level => family.some(row => row.effort === level));
		if (available.length > 1) {
			const name = seed?.name ?? configured.name.replace(/\s*\((?:Minimal|Low|Medium|High|XHigh|Max)\)$/i, "");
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
			parsed.push({
				...configured,
				id: row.slug,
				name: row.slug === base ? (seed?.name ?? row.label) : row.label,
				reasoning: false,
				thinking: undefined,
			});
		}
	}
	return parsed;
}

export function parseAgyModelList(stdout: string): ProviderModelConfig[] {
	return catalogModels(parseRows(stdout));
}

interface CachedRoster {
	home: string;
	email: string;
	expiresAt: number;
	rows: ModelRow[];
}

let rosters = new Map<string, CachedRoster>();

async function readRoster(home?: string, signal?: AbortSignal) {
	const result = await runAgy(["models"], { home, signal, timeout: MODEL_DEADLINE_MS });
	signal?.throwIfAborted();
	if (result.code !== 0) throw new Error("Could not list agy models. Check agy login --status.");
	return parseRows(result.stdout);
}

async function accountRosters(accounts: AgyAccount[], cache: Map<string, CachedRoster>, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const pending: number[] = [];
	const now = Date.now();
	const rostersByIndex = accounts.map(({ id, home, email }, index) => {
		const cached = cache.get(id);
		if (cached?.home === home && cached.email === email && cached.expiresAt > now) return cached.rows;
		if (cached) cache.delete(id);
		pending.push(index);
		return undefined;
	});
	if (!pending.length) return rostersByIndex;
	const deadline = AbortSignal.timeout(MODEL_DEADLINE_MS);
	await mapWithConcurrencyLimitAllSettled(
		pending,
		4,
		async (index, _, probeSignal) => {
			const { id, home, email } = accounts[index];
			const rows = await readRoster(home, probeSignal);
			cache.set(id, { home, email, expiresAt: Date.now() + MODEL_CACHE_MS, rows });
			rostersByIndex[index] = rows;
		},
		signal ? AbortSignal.any([signal, deadline]) : deadline,
	);
	signal?.throwIfAborted();
	return rostersByIndex;
}

export async function accountsAdvertising(
	accounts: AgyAccount[],
	model: string,
	effort?: string,
	signal?: AbortSignal,
): Promise<AgyAccount[]> {
	const rows = await accountRosters(accounts, rosters, signal);
	return accounts.filter((_, index) =>
		rows[index]?.some(row =>
			effort === undefined ? row.slug === model : row.base === model && row.effort === effort,
		),
	);
}

export async function fetchDynamicModels(): Promise<ProviderModelConfig[]> {
	const cache = new Map<string, CachedRoster>();
	rosters = cache;
	try {
		const accounts = await loadAccounts();
		if (!accounts.length) return catalogModels(await readRoster());
		const rows = (await accountRosters(accounts, cache)).flatMap(roster => roster ?? []);
		return rows.length ? catalogModels(rows) : offlineChatModels;
	} catch {
		return offlineChatModels;
	}
}
