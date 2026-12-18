import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { orderedSettings } from "@oh-my-pi/pi-coding-agent/config/all-settings";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { all, bindEffects, combine, effect, lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditFuzzyMatch, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgEvalPy } from "@oh-my-pi/pi-coding-agent/eval/settings";
import {
	type BashPatternApproval,
	cfgBashInterceptorPatterns,
	cfgBashPatterns,
	DEFAULT_BASH_INTERCEPTOR_RULES,
} from "@oh-my-pi/pi-coding-agent/exec/settings";
import { cfgSteeringMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	cfgProvidersMaxInFlightRequests,
	cfgTemperature,
	cfgTopK,
	cfgTopP,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgToolInterceptorRules, DEFAULT_TOOL_INTERCEPTOR_RULES } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgSearxngBasicPassword, cfgSearxngEndpoint } from "@oh-my-pi/pi-coding-agent/web/settings";
import { logger } from "@oh-my-pi/pi-utils";
import { useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";

const tick = () => Promise.resolve();
const rule = (match: string, approval: BashPatternApproval) => ({ match, approval });
/** A setting's effective value and the layer it came from. */
const resolved = (setting: { get(s: Settings): unknown; provenance(s: Settings): string }, settings: Settings) => [
	setting.get(settings),
	setting.provenance(settings),
];

describe("settings registry", () => {
	const box = useSettingsSandbox();

	it("ranks a runtime override over an override env, that env over persisted layers, and a fallback env only over the default", () => {
		Bun.env.PI_EDIT_FUZZY = "0";
		Bun.env.SEARXNG_ENDPOINT = "https://env.example";
		const settings = Settings.isolated();
		cfgEditFuzzyMatch.set(settings, true);
		cfgSearxngEndpoint.set(settings, "https://cfg.example");
		expect(resolved(cfgEditFuzzyMatch, settings)).toEqual([false, "env"]);
		expect(resolved(cfgSearxngEndpoint, settings)).toEqual(["https://cfg.example", "global"]);
		// A CLI flag or session-only write is more specific than the environment.
		cfgEditFuzzyMatch.override(settings, true);
		expect(resolved(cfgEditFuzzyMatch, settings)).toEqual([true, "runtime"]);
		cfgEditFuzzyMatch.clearOverride(settings);
		expect(cfgEditFuzzyMatch.get(settings)).toBe(false);
		expect(resolved(cfgSearxngEndpoint, Settings.isolated())).toEqual(["https://env.example", "env"]);

		// A configured null counts as unset for the fallback env var.
		const cleared = () => Settings.isolated({ "searxng.basicPassword": null });
		Bun.env.SEARXNG_BASIC_PASSWORD = "env-secret";
		expect(resolved(cfgSearxngBasicPassword, cleared())).toEqual(["env-secret", "env"]);
		delete Bun.env.SEARXNG_BASIC_PASSWORD;
		expect(cfgSearxngBasicPassword.isConfigured(cleared())).toBe(false);
		expect(cfgSearxngBasicPassword.provenance(cleared())).toBe("default");
	});

	it("parses a boolean env var like parseFlag: empty is unset, unlisted text is false", () => {
		const configuredOff = Settings.isolated();
		cfgEvalPy.set(configuredOff, false);
		Bun.env.PI_PY = "";
		expect(resolved(cfgEvalPy, configuredOff)).toEqual([false, "global"]);
		Bun.env.PI_PY = "y";
		expect(cfgEvalPy.get(configuredOff)).toBe(true);
		Bun.env.PI_PY = "disabled";
		expect(resolved(cfgEvalPy, Settings.isolated())).toEqual([false, "env"]);
	});

	it("rejects writes whose value does not fit the setting's type", () => {
		const settings = Settings.isolated({ temperature: 0.2 });
		const temperature = lookup("temperature");
		expect(() => temperature?.set(settings, "hot")).toThrow("Invalid value for temperature");
		expect(() => temperature?.override(settings, Number.NaN)).toThrow("Invalid value for temperature");
		expect(() => lookup("steeringMode")?.override(settings, "sometimes")).toThrow("Invalid value for steeringMode");
		expect(resolved(cfgTemperature, settings)).toEqual([0.2, "runtime"]);
	});

	it("recomputes a derivation only when one of its inputs changes", () => {
		const settings = Settings.isolated();
		let computations = 0;
		const sampling = combine({ temperature: cfgTemperature, topP: cfgTopP }, values => {
			computations++;
			return { ...values };
		});

		const first = sampling.get(settings);
		cfgTopK.override(settings, 7);
		expect(sampling.get(settings)).toBe(first);
		expect(computations).toBe(1);
		cfgTemperature.override(settings, 0.3);
		expect(sampling.get(settings)).toEqual({ temperature: 0.3, topP: first.topP });
		expect(computations).toBe(2);
	});

	it("coalesces listener notifications per tick, skips no-op changes, and drops listeners with their scope", async () => {
		const settings = Settings.isolated();
		const seen: [number, number][] = [];
		cfgTemperature.listen(settings, (next, previous) => void seen.push([next, previous]));
		const disposers: (() => void)[] = [];
		cfgTopP.listen({ settings, addDisposer: dispose => void disposers.push(dispose) }, next => {
			seen.push([next, -1]);
		});
		for (const dispose of disposers) dispose();

		const initial = cfgTemperature.get(settings);
		cfgTemperature.override(settings, 0.4);
		cfgTemperature.override(settings, 0.6);
		await tick();
		expect(seen).toEqual([[0.6, initial]]);

		cfgTemperature.override(settings, 0.6);
		cfgTopP.override(settings, 0.5);
		await tick();
		expect(seen).toHaveLength(1);
	});

	it("delivers every synchronous parent write to overlays at any depth until an overlay's own value pins it", async () => {
		const parent = Settings.isolated();
		const child = parent.overlay();
		const grandchild = child.overlay();
		const seen: string[] = [];
		const log = (name: string) => (value: unknown) => void seen.push(`${name}=${value}`);
		cfgTemperature.listen(child, log("temperature"));
		cfgTopP.listen(grandchild, log("grandchild topP"));
		cfgSteeringMode.listen(grandchild, log("grandchild steeringMode"));

		cfgTemperature.override(parent, 0.7);
		cfgTopP.override(parent, 0.33);
		cfgSteeringMode.override(parent, "all");
		expect(cfgSteeringMode.get(grandchild)).toBe("all");
		await tick();
		expect(seen.sort()).toEqual(["grandchild steeringMode=all", "grandchild topP=0.33", "temperature=0.7"]);

		// The child's own value stays local and pins temperature: parent edits no longer reach it.
		cfgTemperature.set(child, 0.1);
		expect(cfgTemperature.get(parent)).toBe(0.7);
		cfgTemperature.override(parent, 0.8);
		await tick();
		expect(cfgTemperature.get(child)).toBe(0.1);
		expect(seen.slice(3)).toEqual(["temperature=0.1"]);
	});

	it("keeps host overlays authoritative and inherited values live, across parent changes and cwd clones", async () => {
		const operator = Settings.isolated({ temperature: 0.2 });
		operator.setModelRole("review", "mock/operator");
		const host = operator.overlay({ topP: 0.5, modelRoles: { plan: "mock/target" } });
		const child = host.overlay({ modelRoles: { advisor: "mock/other" } }, { derived: true });
		expect(operator.grantAuthority().getModelRole("plan")).toBeUndefined();
		expect(host.grantAuthority().getModelRole("plan")).toBe("mock/target");
		// Only subagent-derived views delegate to their host.
		expect(child.grantAuthority()).toBe(host.grantAuthority());
		expect(child.overlay({}, { derived: true }).grantAuthority()).toBe(host.grantAuthority());
		expect(child.grantAuthority().getModelRole("advisor")).toBeUndefined();

		// The host's authority and layer accessors follow its parent's global layer.
		operator.setModelRole("review", "mock/changed");
		expect(host.grantAuthority().getModelRole("review")).toBe("mock/changed");
		expect(host.getGlobalModelRole("review")).toBe("mock/changed");
		expect([host.getModelRoleSource("review"), host.getModelRoleProvenance("review")]).toEqual(["global", "global"]);
		expect(host.getGlobalSettings()).toMatchObject({ modelRoles: { review: "mock/changed" } });

		for (const view of [child, host]) {
			const clone = await view.cloneForCwd(host.getCwd());
			expect([...resolved(cfgTemperature, clone), cfgTopP.get(clone)]).toEqual([0.2, "runtime", 0.5]);
			expect(clone.getModelRole("review")).toBe("mock/changed");
			expect(clone.grantAuthority().getModelRole("plan")).toBe("mock/target");
			expect(clone.grantAuthority().getModelRole("advisor")).toBeUndefined();
		}
	});

	it.each([false, true])("preserves derived=%s when restoring overlay layers", derived => {
		const parent = Settings.isolated();
		const child = parent.overlay({ modelRoles: { review: "mock/target" } }, { derived });
		const restored = parent.restoreOverlay(child.overlayLayers());
		expect(restored.getModelRole("review")).toBe("mock/target");
		expect(restored.grantAuthority().getModelRole("review")).toBe(derived ? undefined : "mock/target");
	});

	it("treats a reordered record as a change, since record order carries precedence", async () => {
		const settings = Settings.isolated({ "edit.modelVariants": { claude: "patch", sonnet: "replace" } });
		const seen: string[][] = [];
		cfgEditModelVariants.listen(settings, value => void seen.push(Object.keys(value)));

		cfgEditModelVariants.override(settings, { sonnet: "replace", claude: "patch" });
		await tick();
		expect(seen).toEqual([["sonnet", "claude"]]);
	});

	it("releases a soft-pinned default on a global write or unset of that setting", () => {
		const written = Settings.isolated();
		cfgTaskMaxConcurrency.pinDefault(written);
		expect(cfgTaskMaxConcurrency.provenance(written)).toBe("runtime");
		cfgTaskMaxConcurrency.set(written, 9);
		expect(resolved(cfgTaskMaxConcurrency, written)).toEqual([9, "global"]);

		const unset = Settings.isolated();
		cfgTaskMaxConcurrency.pinDefault(unset);
		cfgTaskMaxConcurrency.unset(unset);
		expect(cfgTaskMaxConcurrency.provenance(unset)).toBe("default");

		// An explicit runtime override is not a soft pin: a global write stays beneath it.
		const overridden = Settings.isolated();
		cfgTaskMaxConcurrency.override(overridden, 4);
		cfgTaskMaxConcurrency.set(overridden, 9);
		expect(cfgTaskMaxConcurrency.get(overridden)).toBe(4);
	});

	it("warns once per instance about an invalid configured value, unaffected by other instances", async () => {
		await writeYaml(box.configPath, { temperature: "hot", statusLine: { leftSegments: ["modle"] } });
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const count = (prefix: string) =>
			warn.mock.calls.filter(([message]) => String(message).startsWith(prefix)).length;
		const counts = () => [count("Settings: ignoring invalid value"), count("Settings: unknown status line segment")];

		const settings = await Settings.loadReadOnly({ cwd: box.cwd, agentDir: box.agentDir });
		expect(cfgTemperature.get(settings)).toBe(cfgTemperature.default);
		expect(counts()).toEqual([1, 1]);

		// Instances holding valid values never re-arm another instance's warnings.
		const unrelated = Settings.isolated();
		cfgTemperature.get(unrelated);
		await unrelated.cloneForCwd(box.cwd);
		cfgTopK.override(settings, 3);
		cfgTemperature.get(settings);
		cfgTemperature.get(settings.overlay());
		await settings.cloneForCwd(box.cwd);
		expect(counts()).toEqual([1, 1]);

		// Fixing the value in the same instance re-arms it.
		cfgTemperature.override(settings, 0.5);
		cfgTemperature.get(settings);
		cfgTemperature.clearOverride(settings);
		cfgTemperature.get(settings);
		expect(counts()).toEqual([2, 1]);
	});

	it("drives effects synchronously from the newest outstanding hold only", () => {
		const applied: number[] = [];
		const removeEffect = effect(cfgTemperature, value => void applied.push(value));
		const outer = Settings.isolated({ temperature: 0.2 });
		const inner = Settings.isolated({ temperature: 0.4 });
		// The sandbox's reset drops every hold; only effect registrations need removing here.
		bindEffects(outer);
		const releaseInner = bindEffects(inner);
		const releaseRepeat = bindEffects(inner);
		try {
			expect(applied.at(-1)).toBe(0.4);
			cfgTemperature.override(inner, 0.5);
			expect(applied.at(-1)).toBe(0.5);

			const seen = applied.length;
			cfgTemperature.override(inner.overlay(), 0.9);
			cfgTemperature.override(outer, 0.3);
			expect(applied).toHaveLength(seen);

			// A repeat holder's release (idempotent) leaves the other hold on the same instance in charge.
			releaseRepeat();
			releaseRepeat();
			cfgTemperature.override(inner, 0.6);
			expect(applied.at(-1)).toBe(0.6);

			// Releasing the newest hold hands effects back to the previous one, re-applying its value.
			releaseInner();
			expect(applied.at(-1)).toBe(0.3);
			cfgTemperature.override(inner, 0.7);
			expect(applied.at(-1)).toBe(0.3);

			// Test reset restores effect-owned state to the defaults.
			resetSettingsForTest();
			expect(applied.at(-1)).toBe(cfgTemperature.default);
		} finally {
			removeEffect();
		}
	});

	it("subscribes an effect declared during bind once, even if its immediate apply throws", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const seen: number[] = [];
		let removeLate: (() => void) | undefined;
		const settings = Settings.isolated({ temperature: 0.25 });
		const remove = effect(cfgTemperature, next => {
			if (next !== 0.25 || removeLate) return;
			removeLate = effect(cfgTemperature, value => {
				seen.push(value);
				if (value === 0.25) throw new Error("immediate apply");
				return Promise.reject(new Error("change apply"));
			});
		});
		bindEffects(settings);
		try {
			expect(seen).toEqual([0.25]);
			cfgTemperature.override(settings, 0.5);
			expect(seen).toEqual([0.25, 0.5]);
			await tick();
			expect(warn.mock.calls.filter(([message]) => message === "Settings: listener failed")).toHaveLength(2);

			removeLate?.();
			cfgTemperature.override(settings, 0.75);
			expect(seen).toEqual([0.25, 0.5]);
		} finally {
			removeLate?.();
			remove();
		}
	});

	it("lists every registered setting exactly once in panel order", () => {
		const ordered = orderedSettings();
		expect(new Set(ordered).size).toBe(ordered.length);
		expect(new Set(ordered)).toEqual(new Set(all()));
	});

	it("migrates, normalizes, and validates constructor overrides like handle writes", () => {
		expect(() => Settings.isolated({ temprature: 0.2 })).toThrow('Unknown setting "temprature"');
		expect(() => Settings.isolated().overlay({ "nope.nope": 1 })).toThrow('Unknown setting "nope.nope"');
		expect(cfgSteeringMode.get(Settings.isolated({ queueMode: "all" }))).toBe("all");
		expect(
			cfgProvidersMaxInFlightRequests.get(Settings.isolated({ "providers.maxInFlightRequests": { openai: 2.7 } })),
		).toEqual({ openai: 2 });
		expect(() => Settings.isolated({ "providers.maxInFlightRequests": { openai: 0 } })).toThrow(
			"Provider request limits must be positive numbers: openai",
		);
		expect(() =>
			Settings.isolated().overlay({ "task.agentCompactionThresholdOverrides": { scout: "eighty" } }),
		).toThrow("Invalid task.agentCompactionThresholdOverrides.scout");
		expect(() => Settings.isolated({ temperature: "hot" })).toThrow("Invalid value for temperature");
		expect(cfgModelRoles.get(Settings.isolated({ modelRoles: { smol: "a/b" } }))).toEqual({ smol: "a/b" });
	});

	it("resolves quota role maps without merging or flattening sibling roles", () => {
		const shares = { "@alpha": 70, "@beta": 40 };
		const settings = Settings.isolated({
			modelRoles: { default: shares, alias: "@default", cycleA: "@cycleB", cycleB: "@cycleA" },
		});
		expect(settings.getModelRole("default")).toBe("@alpha,@beta");
		expect(settings.getModelRoles().default).toBe("@alpha,@beta");
		expect(settings.getModelRoleShares("alias")).toEqual(shares);
		expect(settings.getModelRoleShares("cycleA")).toBeUndefined();
		settings.overrideModelRoles({ other: "provider/model" });
		expect(settings.getModelRoleShares("default")).toEqual(shares);

		const replacement = { "@beta": 20, "@gamma": 30 };
		const overlay = settings.overlay({ modelRoles: { default: replacement } });
		expect(overlay.getModelRoleShares("default")).toEqual(replacement);
		expect(overlay.getModelRole("default")).toBe("@beta,@gamma");
	});

	it("rejects malformed quota role maps without requiring child roles to exist", () => {
		expect(() => Settings.isolated({ modelRoles: { default: { "@one": 10 } } })).toThrow();
		expect(() => Settings.isolated({ modelRoles: { default: { "@default": 10, "@two": 20 } } })).toThrow();
		expect(() => Settings.isolated({ modelRoles: { default: { one: 10, "@two": 20 } } })).toThrow();
		expect(() => Settings.isolated({ modelRoles: { default: { "@one": 0, "@two": 20 } } })).toThrow();
		expect(() => Settings.isolated({ modelRoles: { default: { "@one": Infinity, "@two": 20 } } })).toThrow();
		expect(
			Settings.isolated({ modelRoles: { default: { "@one": 50, "@two": 100 } } }).getModelRoleShares("default"),
		).toEqual({ "@one": 50, "@two": 100 });
	});

	it("resolves path-scoped bash.patterns, bashInterceptor.patterns, and toolInterceptor.rules entries for the current cwd", async () => {
		const repoA = box.path("repo-a");
		const prod = path.join(repoA, "prod");
		const repoB = box.path("repo-b");
		const other = box.path("other");
		for (const dir of [prod, repoB, other]) fs.mkdirSync(dir, { recursive: true });
		const repoATool = { pattern: "^\\s*repo-a-tool\\b", tool: "read", message: "Use read in repo-a." };
		const repoAEval = { tools: ["eval"], pattern: "\\brepoAHelper\\s*\\(", message: "Use read in repo-a." };
		await writeYaml(box.configPath, {
			bash: {
				patterns: [
					{
						path: repoA,
						...rule("rm -rf *", "deny"),
						patterns: [rule("make*", "allow"), { path: prod, ...rule("terraform apply*", "deny") }],
					},
					{ paths: [repoB], patterns: [rule("cargo test*", "allow")] },
					// A null path names no scope, so the entry applies everywhere.
					{ path: null, ...rule("curl *", "prompt") },
				],
			},
			bashInterceptor: { patterns: [{ pathPrefix: repoA, patterns: [repoATool] }] },
			toolInterceptor: { rules: [{ pathPrefix: repoA, rules: [repoAEval] }] },
		});
		const curl = rule("curl *", "prompt");
		const repoARules = [rule("rm -rf *", "deny"), rule("make*", "allow")];

		const settings = await Settings.loadIsolated({ cwd: prod, agentDir: box.agentDir });
		expect(cfgBashPatterns.get(settings)).toMatchObject([...repoARules, rule("terraform apply*", "deny"), curl]);
		expect(cfgBashInterceptorPatterns.get(settings)).toEqual([repoATool, ...DEFAULT_BASH_INTERCEPTOR_RULES]);
		expect(cfgToolInterceptorRules.get(settings)).toEqual([repoAEval, ...DEFAULT_TOOL_INTERCEPTOR_RULES]);
		await settings.reloadForCwd(repoA);
		expect(cfgBashPatterns.get(settings)).toMatchObject([...repoARules, curl]);
		await settings.reloadForCwd(repoB);
		expect(cfgBashPatterns.get(settings)).toMatchObject([rule("cargo test*", "allow"), curl]);
		expect(cfgBashInterceptorPatterns.get(settings)).toEqual(DEFAULT_BASH_INTERCEPTOR_RULES);
		expect(cfgToolInterceptorRules.get(settings)).toEqual(DEFAULT_TOOL_INTERCEPTOR_RULES);
		await settings.reloadForCwd(other);
		expect(cfgBashPatterns.get(settings)).toMatchObject([curl]);
	});

	it("rejects malformed scoped toolInterceptor.rules containers on config file load", async () => {
		await writeYaml(box.configPath, {
			toolInterceptor: {
				rules: [
					{
						pathPrefix: box.cwd,
						rules: { tools: ["eval"], pattern: "foo", message: "mapping instead of sequence" },
					},
				],
			},
		});
		await expect(Settings.loadIsolated({ cwd: box.cwd, agentDir: box.agentDir })).rejects.toThrow(
			/scoped 'rules' must be an array/,
		);
	});

	it("prepends overlay and project list rules onto global ones; an empty list resets and a null is unset", async () => {
		const projectRule = { pattern: "^\\s*custom\\s+", tool: "read", message: "Use read." };
		const scopedRule = { ...projectRule, pattern: "^\\s*scoped\\s+" };
		await writeYaml(box.configPath, {
			bash: { patterns: [rule("git status*", "allow")] },
			// Only path-scoped global entries: the built-in interceptor rules must survive the merge.
			bashInterceptor: { patterns: [{ path: box.cwd, patterns: [scopedRule] }] },
		});
		const projectEvalRule = { tools: ["eval"], pattern: "\\bcustomEval\\s*\\(", message: "Use read." };
		await writeYaml(path.join(box.cwd, ".omp", "config.yml"), {
			bash: { patterns: [rule("make build*", "allow")] },
			bashInterceptor: { patterns: [projectRule] },
			toolInterceptor: { rules: [projectEvalRule] },
		});
		let overlays = 0;
		const load = async (overlay: object, agentDir = box.agentDir) => {
			const overlayFile = box.path(`overlay-${overlays++}.yml`);
			await writeYaml(overlayFile, overlay);
			return Settings.loadReadOnly({ cwd: box.cwd, agentDir, configFiles: [overlayFile] });
		};
		const merged = [rule("cargo test*", "allow"), rule("make build*", "allow"), rule("git status*", "allow")];

		const settings = await load({ bash: { patterns: [rule("cargo test*", "allow")] } });
		expect(cfgBashPatterns.get(settings)).toEqual(merged);
		expect(cfgBashInterceptorPatterns.get(settings)).toEqual([
			projectRule,
			scopedRule,
			...DEFAULT_BASH_INTERCEPTOR_RULES,
		]);
		expect(cfgToolInterceptorRules.get(settings)).toEqual([projectEvalRule, ...DEFAULT_TOOL_INTERCEPTOR_RULES]);
		// Runtime overrides replace the effective list wholesale until cleared.
		cfgBashPatterns.override(settings, [rule("echo *", "allow")]);
		expect(cfgBashPatterns.get(settings)).toEqual([rule("echo *", "allow")]);
		cfgBashPatterns.clearOverride(settings);
		expect(cfgBashPatterns.get(settings)).toEqual(merged);

		expect(cfgBashPatterns.get(await load({ bash: { patterns: [] } }))).toEqual([]);
		const nullAgentDir = box.path("null-agent");
		await writeYaml(path.join(nullAgentDir, "config.yml"), { bashInterceptor: { patterns: null } });
		expect(cfgBashInterceptorPatterns.get(await load({}, nullAgentDir))).toEqual([
			projectRule,
			...DEFAULT_BASH_INTERCEPTOR_RULES,
		]);
	});
});
