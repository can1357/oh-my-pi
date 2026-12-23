import { getEnvApiKey } from "@oh-my-pi/pi-ai";
import type { AgentStorageApi } from "../../session/agent-storage";
import { findFirecrawlApiKey } from "../firecrawl";
import { findParallelApiKey } from "../parallel";
import { findCredential } from "../search/providers/utils";
import { exaMonitorBackend } from "./exa";
import { firecrawlMonitorBackend } from "./firecrawl";
import { parallelMonitorBackend } from "./parallel";
import type { MonitorBackend, MonitorFrequency, MonitorProvider } from "./types";

export * from "./types";

export const MONITOR_BACKENDS: Record<MonitorProvider, MonitorBackend> = {
	parallel: parallelMonitorBackend,
	firecrawl: firecrawlMonitorBackend,
	exa: exaMonitorBackend,
};

const HOURS_PER_UNIT = { h: 1, d: 24, w: 168 } as const;
const MAX_FREQUENCY_HOURS = 30 * 24;

/** Parses `<n>h|d|w` (1 hour to 30 days); undefined means daily. Throws on anything else. */
export function parseMonitorFrequency(value: string | undefined): MonitorFrequency {
	const text = (value ?? "1d").trim().toLowerCase();
	const match = /^(\d+)([hdw])$/.exec(text);
	const hours = match ? Number(match[1]) * HOURS_PER_UNIT[match[2] as keyof typeof HOURS_PER_UNIT] : 0;
	if (hours < 1 || hours > MAX_FREQUENCY_HOURS) {
		throw new Error(`Invalid monitor frequency "${value}": use <n>h, <n>d or <n>w between 1h and 30d.`);
	}
	return { text, hours };
}

/**
 * Which provider minted a monitor id: Parallel `monitor_<hex>`, Firecrawl UUIDs, Exa 26-char ids for
 * search monitors and `monitor_<base36>` for URL monitors.
 */
export function inferMonitorProvider(id: string): MonitorProvider | undefined {
	if (id.startsWith("monitor_")) return /^monitor_[0-9a-f]+$/i.test(id) ? "parallel" : "exa";
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return "firecrawl";
	if (/^[0-9a-z]{26}$/.test(id)) return "exa";
	return undefined;
}

/** API keys per provider, in default-provider order; providers without a key are absent. */
export async function resolveMonitorKeys(
	storage: AgentStorageApi | null | undefined,
): Promise<Partial<Record<MonitorProvider, string>>> {
	const [parallel, firecrawl, exa] = await Promise.all([
		findParallelApiKey(storage),
		findFirecrawlApiKey(storage),
		findCredential(storage, getEnvApiKey("exa"), "exa"),
	]);
	const keys: Partial<Record<MonitorProvider, string>> = {};
	if (parallel) keys.parallel = parallel;
	if (firecrawl) keys.firecrawl = firecrawl;
	if (exa) keys.exa = exa;
	return keys;
}
