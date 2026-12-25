/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The host the advisor-config corpus was captured with, rebuilt for the pi-tui
 * overlay, and each case's steps by label.
 */
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createRoot, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import type { WatchdogConfigDoc } from "../../../src/advisor/advisor-config-types";
import { resolveModelOverride } from "../../../src/config/model-resolver";
import { Settings } from "../../../src/config/settings";
import {
	AdvisorConfigOverlay,
	type AdvisorConfigCallbacks,
	type AdvisorConfigDeps,
	type AdvisorConfigStat,
} from "../../../src/ui/overlays/advisor-config";

const mk = (id: string, provider: string, reasoning = false) =>
	buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://x",
		reasoning,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});
const models = [
	mk("claude-sonnet-4-5", "anthropic", true),
	mk("claude-haiku", "anthropic"),
	mk("llama-3.1-70b", "ollama"),
];

const later = CORPUS_NOW + 3 * 3600_000 + 30_000;
const reports = [
	{
		provider: "anthropic",
		fetchedAt: CORPUS_NOW,
		limits: [
			{
				id: "a",
				label: "work",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5h window", resetsAt: later },
				amount: { usedFraction: 0.42, unit: "percent" },
			},
			{
				id: "b",
				label: "",
				scope: { provider: "anthropic", windowId: "7d" },
				window: { id: "7d", label: "Weekly" },
				amount: { used: 9, limit: 10, unit: "requests" },
			},
		],
	},
] as UsageReport[];

const mainDoc = (): WatchdogConfigDoc => ({
	instructions: "Shared baseline: be terse.\nSecond line.",
	advisors: [
		{
			name: "Architect",
			model: "anthropic/claude-sonnet-4-5:high",
			tools: ["read", "lsp"],
			instructions:
				"Watch the architecture. Flag layering violations, cyclic imports and hidden global state; prefer boring designs — 日本語のテキストも折り返す。",
			reviewMode: "agent-end",
			reviewInterval: 3,
		},
		{
			name: "A very long advisor name that keeps going and going ✨",
			enabled: false,
			tools: [],
			syncBacklog: "strict",
		},
	],
	warnings: ['/repo/WATCHDOG.yml: advisor "\x1b[31mBad\tName\x1b[0m" dropped — boom'],
});

const userDoc = (): WatchdogConfigDoc => ({
	advisors: [{ name: "User advisor", model: "ollama/llama-3.1-70b" }],
	warnings: ["~/.omp/WATCHDOG.yml: advisor x dropped — no model"],
});

/** A built overlay plus the fixture knobs steps turn. */
export interface AdvisorFixture {
	readonly root: UiNode;
	/** The live stats' input-token count (the "live stats change" step bumps it). */
	readonly statTokens: Signal<number>;
}

interface CaseOptions {
	readonly doc: () => WatchdogConfigDoc;
	readonly withData: boolean;
	readonly deps?: Partial<AdvisorConfigDeps>;
}

const CASES: Record<string, CaseOptions> = {
	roster: { doc: mainDoc, withData: true },
	"detail-editors": { doc: mainDoc, withData: true },
	"model-thinking": { doc: mainDoc, withData: true },
	"unavailable-model": {
		doc: () => ({ advisors: [{ name: "Reviewer", model: "missing-provider/missing-model:high" }] }),
		withData: false,
	},
	"native-prefs": { doc: mainDoc, withData: true },
	// Levels and model spellings the thinking list has no row for.
	"unlisted-levels": {
		doc: () => ({
			advisors: [
				{ name: "Auto", model: "anthropic/claude-sonnet-4-5:auto" },
				{ name: "Off", model: "anthropic/claude-sonnet-4-5:off" },
				{ name: "Bare id", model: "claude-sonnet-4-5:high" },
				{ name: "Off without levels", model: "anthropic/claude-haiku:off" },
				{ name: "Bare id without levels", model: "claude-haiku" },
			],
		}),
		withData: false,
	},
	// Selectors that only resolve to a model: role aliases, fallback lists and a partial name.
	"indirect-models": {
		doc: () => ({
			advisors: [
				{ name: "Alias", model: "@smol" },
				{ name: "List", model: "anthropic/claude-haiku:off, ollama/llama-3.1-70b" },
				{ name: "Partial name", model: "haiku" },
				{ name: "Alias with levels", model: "@deep" },
				{ name: "List with levels", model: "anthropic/claude-sonnet-4-5:high, anthropic/claude-haiku" },
			],
		}),
		withData: false,
		deps: {
			resolveModel: selector =>
				resolveModelOverride(
					[selector],
					{ getAvailable: () => models },
					Settings.isolated({ modelRoles: { deep: "anthropic/claude-sonnet-4-5" } }),
				).model,
		},
	},
	"scope-switch-dirty": { doc: mainDoc, withData: false },
	"empty-seeded": {
		doc: () => ({ advisors: [] }),
		withData: false,
		deps: { defaultModelLabel: undefined, syncBacklog: undefined },
	},
};

/**
 * The live stats' input tokens when a case starts: the builder's counter is
 * module state, so the roster's "live stats change" carried into every case
 * recorded after it (roster dark, roster light, then the rest).
 */
function initialTokens(caseName: string, theme: string): number {
	if (caseName !== "roster") return 3200;
	return theme === "dark" ? 1200 : 2200;
}

export function buildAdvisorConfig(
	caseName: string,
	theme: string,
	effects?: Partial<AdvisorConfigCallbacks>,
): AdvisorFixture {
	const options = CASES[caseName];
	if (!options) throw new Error(`unknown case ${caseName}`);
	const statTokens = signal(initialTokens(caseName, theme));
	const stats = (): AdvisorConfigStat[] => [
		{
			name: "Architect",
			sessionId: "s1",
			status: "running",
			model: { provider: "anthropic" },
			tokens: { input: statTokens(), output: 340, cacheRead: 50 },
			cost: 0.0123,
			contextWindow: 200_000,
			contextTokens: 12_345,
		},
		{
			name: "default",
			status: "idle",
			tokens: { input: 1, output: 1, cacheRead: 0 },
			cost: 0,
			contextWindow: 0,
			contextTokens: 0,
		},
	];
	const deps: AdvisorConfigDeps = {
		getAvailableModels: () => models,
		resolveModel: selector => resolveModelOverride([selector], { getAvailable: () => models }).model,
		mruOrder: ["anthropic/claude-haiku"],
		defaultToolNames: new Set(["read", "grep", "glob"]),
		scopedModels: [],
		availableToolNames: ["read", "grep", "glob", "lsp", "web_search"],
		syncBacklog: "3",
		defaultModelLabel: "anthropic/claude-haiku",
		...options.deps,
	};
	const callbacks: AdvisorConfigCallbacks = {
		loadDoc: async () => userDoc(),
		save: async () => {},
		close: () => {},
		notify: () => {},
		warn: () => {},
		...(options.withData
			? {
					stats,
					getUsageReports: async () => reports,
					getQuotaLimitFilter: () => (_report, limit) => limit.id !== "zzz",
				}
			: {}),
		...effects,
	};
	const root = createRoot(
		() =>
			(
				<AdvisorConfigOverlay
					deps={deps}
					scope="project"
					doc={options.doc()}
					callbacks={callbacks}
					now={() => CORPUS_NOW}
				/>
			) as UiNode,
	);
	return { root, statTokens };
}
