import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { Effort } from "@oh-my-pi/pi-ai";
import { ensureAccounts, linkedAccountIds } from "./accounts";
import { runAgy } from "./cli";

export const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const imageModel = "gemini-nano-banana-3";
const levels: Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const standard = levels.slice(0, 3);
const extended = levels.slice(0, 4);

function chat(id: string, name: string, defaultLevel?: Effort, efforts = standard): ProviderModelConfig {
	const claude = id.startsWith("claude-");
	return {
		id,
		name,
		input: ["text", "image", "audio"],
		cost,
		contextWindow: claude ? 1_000_000 : 1_048_576,
		maxTokens: claude ? 128_000 : 262_144,
		reasoning: Boolean(defaultLevel),
		thinking: defaultLevel ? { mode: "effort", defaultLevel, efforts } : undefined,
	};
}

const offlineChatModels: ProviderModelConfig[] = [
	chat("gemini-4-neon", "Gemini Neon", Effort.High, extended),
	chat("gemini-4-carbon", "Gemini Carbon", Effort.Medium),
	chat("gemini-4-hydrogen", "Gemini Hydrogen", Effort.Medium, extended),
	chat("gemini-helium", "Gemini Helium", Effort.High, extended),
	chat("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
	chat("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
	chat("claude-opus-5-5", "Claude Opus 5.5", Effort.Medium),
	chat("claude-sonnet-5-5", "Claude Sonnet 5.5", Effort.Medium),
];

export const models: ProviderModelConfig[] = [
	{
		id: imageModel,
		name: "Nano Banana 3",
		kind: "image",
		api: "antigravity-acp",
		input: ["text", "image"],
		cost,
		reasoning: false,
		contextWindow: 0,
		maxTokens: 0,
	},
];

export function parseAgyModelList(stdout: string): ProviderModelConfig[] {
	const families = new Map<string, { name: string; efforts: Set<Effort> }>();
	for (const line of Bun.stripANSI(stdout).split(/\r?\n/)) {
		const match = /^([\w.-]+)(?:\t+| {2,})(.+?)\s*$/.exec(line);
		if (!match) continue;
		const [, slug, label] = match;
		const effort = levels.find(level => slug.endsWith(`-${level}`) && label.toLowerCase().endsWith(`(${level})`));
		const id = effort ? slug.slice(0, -effort.length - 1) : slug;
		if (id === imageModel) continue;
		const name = effort ? label.slice(0, -effort.length - 2).trimEnd() : label;
		let family = families.get(id);
		if (!family) families.set(id, (family = { name, efforts: new Set() }));
		if (effort) family.efforts.add(effort);
	}
	if (!families.size) throw new Error("Could not parse the agy model list.");
	return Array.from(families, ([id, family]) => {
		const available = levels.filter(level => family.efforts.has(level));
		const preferred = offlineChatModels.find(model => model.id === id)?.thinking?.defaultLevel;
		const level = preferred && family.efforts.has(preferred) ? preferred : family.efforts.values().next().value;
		return chat(id, family.name, level, available);
	});
}

export async function fetchDynamicModels(): Promise<ProviderModelConfig[]> {
	try {
		const accounts = await ensureAccounts();
		const linked = linkedAccountIds();
		const account = linked ? accounts.find(item => linked.includes(item.id)) : accounts[0];
		if (linked && !account) return offlineChatModels;
		const result = await runAgy(["models"], { home: account?.home, timeout: 10_000 });
		if (result.code !== 0) throw new Error("Could not list agy models. Check agy login --status.");
		return parseAgyModelList(result.stdout);
	} catch {
		return offlineChatModels;
	}
}
