import { afterEach, expect, it, mock } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type AutoQaGrievance,
	resolveAutoQaConsent,
	setAutoQaConsentHandler,
} from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import { cfgDevAutoqaConsent } from "@oh-my-pi/pi-coding-agent/tools/settings";

const grievance: AutoQaGrievance = {
	tool: "read",
	report: "selector dropped a line",
	source: "builtin",
	model: "unknown",
	version: "0.0.0",
};

afterEach(() => setAutoQaConsentHandler(null));

it("denies by default without persisting a permanent answer", async () => {
	const local = Settings.isolated();
	expect(await resolveAutoQaConsent(local, grievance)).toBe(false);
	expect(cfgDevAutoqaConsent.get(local)).toBe("unset");
});

it.each([
	["granted", true, false],
	["denied", false, false],
	["granted", true, true],
] as const)("honors %s without re-prompting (from host: %s)", async (consent, granted, useHost) => {
	const saved = Settings.isolated({ "dev.autoqaConsent": consent });
	const handler = mock(async () => !granted);
	setAutoQaConsentHandler(handler, useHost ? saved : undefined);
	expect(await resolveAutoQaConsent(useHost ? Settings.isolated() : saved, grievance)).toBe(granted);
	expect(handler).not.toHaveBeenCalled();
});

it.each([true, false])("shares a prompt and persists its %s answer in both settings instances", async decision => {
	const local = Settings.isolated();
	const persistent = Settings.isolated();
	const pending = Promise.withResolvers<boolean>();
	const handler = mock(() => pending.promise);
	setAutoQaConsentHandler(handler, persistent);
	const results = Promise.all([resolveAutoQaConsent(local, grievance), resolveAutoQaConsent(local, grievance)]);
	pending.resolve(decision);
	expect(await results).toEqual([decision, decision]);
	expect(await resolveAutoQaConsent(local, grievance)).toBe(decision);
	expect(handler).toHaveBeenCalledTimes(1);
	const expected = decision ? "granted" : "denied";
	expect(cfgDevAutoqaConsent.get(local)).toBe(expected);
	expect(cfgDevAutoqaConsent.get(persistent)).toBe(expected);
});

it.each(["throws", "dismisses"] as const)("re-prompts if the handler %s without saving a decision", async mode => {
	const local = Settings.isolated();
	const persistent = Settings.isolated();
	const handler = mock(async () => {
		if (mode === "throws") throw new Error("dialog crashed");
		return null;
	});
	setAutoQaConsentHandler(handler, persistent);
	for (let i = 0; i < 2; i++) expect(await resolveAutoQaConsent(local, grievance)).toBe(false);
	expect(handler).toHaveBeenCalledTimes(2);
	expect(cfgDevAutoqaConsent.get(local)).toBe("unset");
	expect(cfgDevAutoqaConsent.get(persistent)).toBe("unset");
});
