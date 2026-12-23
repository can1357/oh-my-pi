import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fallbackCreditTargets } from "@oh-my-pi/pi-catalog/compat/fallback-credit";
import { fixtureModel } from "./helpers/ucatalog1";

const fableTargets = ["claude-opus-4-8", "claude-opus-5"];
const cases: [string, string[]][] = [
	["claude-fable-5-1", fableTargets],
	["claude-opus-5-6", ["claude-opus-4-8", "claude-opus-5", "claude-opus-5-5"]],
	["claude-opus-5-5", fableTargets],
	["claude-opus-5", ["claude-opus-4-8"]],
	["claude-sonnet-5-6", ["claude-sonnet-5", "claude-sonnet-5-5"]],
	["claude-sonnet-5-5", ["claude-sonnet-5"]],
	["claude-opus-4-8", []],
	["claude-sonnet-5", []],
	["claude-opus-5-1", []],
];

test.each(cases)("restricts %s refusal-credit redemption to its documented targets", (id, expected) => {
	const model = buildModel(
		fixtureModel(id, "anthropic-messages", "anthropic", { baseUrl: "https://api.anthropic.com" }),
	);
	expect([...fallbackCreditTargets(model)].sort()).toEqual(expected);
});
