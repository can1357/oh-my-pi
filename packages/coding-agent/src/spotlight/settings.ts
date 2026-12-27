/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import {
	STENCIL_SPOTLIGHT_MODELS,
	STENCIL_SPOTLIGHT_URL_ENV,
	stencilCloudUrl,
} from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { register } from "../config/registry";
import { ALL_TOOLS } from "./types";

export const cfgSpotlightExperimentEnabled = register({
	id: "spotlight.experiment.enabled",
	env: "PI_SPOTLIGHT_EXPERIMENT",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Developer",
		label: "Spotlight Experiment",
		description:
			"Shape tool output, rank find results, and compact context with Stencil Spotlight, logging each shaped result to the session. Off, nothing calls Spotlight",
	},
});

/** Whether `find` ranks candidate files with Spotlight when the experiment is on. */
export const cfgSpotlightExperimentFind = register({
	id: "spotlight.experiment.find",
	env: "PI_SPOTLIGHT_FIND",
	type: "boolean",
	default: true,
});

/**
 * Share of would-be cuts held out at random: the model gets the unshaped (plain) result instead, and the trace records
 * the cut it would have made, as the counterfactual for the cuts applied.
 */
export const cfgSpotlightExperimentHoldout = register({
	id: "spotlight.experiment.holdout",
	env: { name: "PI_SPOTLIGHT_HOLDOUT", parse: parseShare },
	type: "number",
	default: 0.05,
	validate: raw => validateShare("spotlight.experiment.holdout", raw),
});

/**
 * Share of the results not held out that are shaped without Spotlight: the no-score fallback rules decide the cut, so
 * score-free cuts against scored ones measure what Spotlight's ranking adds.
 */
export const cfgSpotlightExperimentScoreFree = register({
	id: "spotlight.experiment.scoreFree",
	env: { name: "PI_SPOTLIGHT_SCORE_FREE", parse: parseShare },
	type: "number",
	default: 0.15,
	validate: raw => validateShare("spotlight.experiment.scoreFree", raw),
});

/**
 * The tools whose results the experiment shapes and journals, by name (`*`: every tool). A tool left out returns its
 * plain result and is not journaled.
 */
export const cfgSpotlightExperimentTools = register({
	id: "spotlight.experiment.tools",
	env: { name: "PI_SPOTLIGHT_TOOLS", parse: parseToolList },
	type: "array",
	default: [ALL_TOOLS] as readonly string[],
});

/** A comma-separated list of tool names, or unset when it names none. */
function parseToolList(raw: string): readonly string[] | undefined {
	const names = raw
		.split(",")
		.map(name => name.trim())
		.filter(Boolean);
	return names.length > 0 ? names : undefined;
}

function validateShare(id: string, raw: unknown): void {
	if (raw === undefined || parseShare(String(raw)) !== undefined) return;
	throw new Error(`Invalid ${id}: expected a number from 0 to 1, got ${Bun.inspect(raw)}.`);
}

/** A share from text: a number in [0, 1], else unset. */
function parseShare(raw: string): number | undefined {
	const text = raw.trim();
	if (!text) return undefined;
	const value = Number(text);
	return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

/**
 * Which service ranks shaped tool output: Stencil Spotlight, or the session's `judge` role. `judge` needs no
 * Stencil credential and sends nothing to Stencil, so it also suits sessions that shape output without an account.
 */
export const cfgSpotlightRanker = register({
	id: "spotlight.ranker",
	env: "PI_SPOTLIGHT_RANKER",
	type: "enum",
	values: ["spotlight", "judge"] as const,
	default: "spotlight",
});

export const cfgSpotlightUrl = register({
	id: "spotlight.url",
	env: STENCIL_SPOTLIGHT_URL_ENV,
	type: "string",
	// `STENCIL_CLOUD_URL`'s route; the variable above and a configured value both win over it.
	default: stencilCloudUrl("/v1/spotlight"),
});

export const cfgSpotlightModel = register({
	id: "spotlight.model",
	type: "string",
	default: STENCIL_SPOTLIGHT_MODELS[0],
	ui: {
		tab: "tools",
		group: "Developer",
		label: "Spotlight Model",
		description: "Ranker used by Spotlight. For a custom endpoint, set its model ID in spotlight.model.",
		condition: "spotlightEnabled",
		options: STENCIL_SPOTLIGHT_MODELS.map(id => ({ value: id, label: id })),
	},
});

export const cfgSpotlightThinking = register({
	id: "spotlight.thinking",
	type: "enum",
	values: ["low", "med", "high", "max"] as const,
	default: "med",
});

/** Budget of one Spotlight ranking inside a tool call; past it the call falls back to unranked rules. */
export const cfgSpotlightTimeoutMs = register({
	id: "spotlight.timeoutMs",
	type: "number",
	default: 5000,
});
