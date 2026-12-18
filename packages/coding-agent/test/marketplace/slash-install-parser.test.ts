import { describe, expect, it } from "bun:test";
import {
	parseMarketplaceInstallArgs,
	parsePluginScopeArgs,
} from "@oh-my-pi/pi-coding-agent/slash-commands/marketplace-install-parser";

const SPEC = "hello@market";
const parseScope = (rest: string) => parsePluginScopeArgs(rest, "Usage: /test [--scope user|project] <id@mkt>");

describe("parseMarketplaceInstallArgs", () => {
	it.each([
		[SPEC, false, "user"],
		[`--force ${SPEC}`, true, "user"],
		[`--scope user ${SPEC}`, false, "user"],
		[`${SPEC} --force`, true, "user"],
		[`--scope project ${SPEC} --force`, true, "project"],
		[`  ${SPEC}  `, false, "user"],
	] as const)("parses %p", (rest, force, scope) => {
		expect(parseMarketplaceInstallArgs(rest)).toEqual({ force, scope, installSpec: SPEC });
	});

	it.each([
		["", /Usage:/],
		["hello-world", /Usage:/],
		["--force", /Usage:/],
		[`--froce ${SPEC}`, /Unknown flag.*--froce/],
		[`--scope admin ${SPEC}`, /Invalid --scope value.*admin/],
		[`${SPEC} --scope`, /requires a value/],
		[`--scope --force ${SPEC}`, /requires a value/],
		["a@x b@y", /Unexpected argument/],
	])("rejects %p", (rest, error) => {
		expect(parseMarketplaceInstallArgs(rest)).toEqual({ error: expect.stringMatching(error) });
	});
});

describe("parsePluginScopeArgs", () => {
	it.each([
		[SPEC, undefined],
		[`--scope user ${SPEC}`, "user"],
		[`${SPEC} --scope project`, "project"],
		[`  ${SPEC}  `, undefined],
	] as const)("parses %p", (rest, scope) => {
		expect(parseScope(rest)).toEqual({ pluginId: SPEC, scope });
	});

	it.each([
		["", /Usage:/],
		["--scope project", /Usage:/],
		[`--froce ${SPEC}`, /Unknown flag.*--froce/],
		["a@x b@y", /Unexpected argument/],
		[`--scope admin ${SPEC}`, /Invalid --scope value.*admin/],
		[`${SPEC} --scope`, /requires a value/],
		[`--scope --other ${SPEC}`, /requires a value/],
	])("rejects %p", (rest, error) => {
		expect(parseScope(rest)).toEqual({ error: expect.stringMatching(error) });
	});
});
