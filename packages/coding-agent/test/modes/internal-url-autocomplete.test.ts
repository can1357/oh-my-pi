import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as capability from "@oh-my-pi/pi-coding-agent/capability";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import type { SSHHost } from "@oh-my-pi/pi-coding-agent/capability/ssh";
import type { CapabilityResult } from "@oh-my-pi/pi-coding-agent/capability/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { resetActiveSkillsForTests, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import {
	applyInternalUrlCompletion,
	extractInternalUrlContext,
	getInternalUrlSuggestions,
	isInternalUrlPrefix,
} from "@oh-my-pi/pi-coding-agent/internal-urls/completion";
import { PromptActionAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/prompt-actions";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function skill(name: string, description = ""): Skill {
	return { name, description, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}`, source: "test" };
}

function rule(name: string, description?: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		...(description ? { description } : {}),
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

describe("internal-url-autocomplete", () => {
	beforeEach(() => {
		setActiveSkills([skill("humanizer", "Remove AI tells"), skill("react", "React UI"), skill("tla", "TLA+ specs")]);
		setActiveRules([rule("python", "robomp rules"), rule("style")]);
	});

	afterEach(() => {
		resetActiveSkillsForTests();
		resetActiveRulesForTests();
		vi.restoreAllMocks();
	});

	it.each([
		["local://", "local", "", "local://"],
		["local:/", "local", "", "local:/"],
		["look at skill://hum", "skill", "hum", "skill://hum"],
		["local://dir/file.json", "local", "dir/file.json", "local://dir/file.json"],
	])("extracts the in-progress URL from %s", (text, scheme, query, token) => {
		expect(extractInternalUrlContext(text)).toEqual({ scheme, query, token });
	});

	it.each(["https://example.com/x", "note: hello", "local:"])("ignores a non-completable token: %s", text => {
		expect(extractInternalUrlContext(text)).toBeNull();
	});

	describe("getInternalUrlSuggestions", () => {
		it("lists every skill for a bare skill:// and prefixes the scheme", async () => {
			const result = await getInternalUrlSuggestions("skill://");
			expect(result).not.toBeNull();
			expect(result!.prefix).toBe("skill://");
			expect(result!.items.map(i => i.value).sort()).toEqual(["skill://humanizer", "skill://react", "skill://tla"]);
		});

		it("fuzzy-filters candidates by the typed query", async () => {
			const result = await getInternalUrlSuggestions("skill://hum");
			expect(result!.items.map(i => i.value)).toEqual(["skill://humanizer"]);
		});

		it("ranks an exact/prefix match ahead of a scattered subsequence", async () => {
			// "ra" is a prefix of "react" (score 80) and a subsequence of "humanizer" (lower).
			const result = await getInternalUrlSuggestions("skill://ra");
			expect(result!.items[0]!.value).toBe("skill://react");
		});

		it.each(["skill://zzzzz", "issue://"])("returns no candidates for %s", async text => {
			expect(await getInternalUrlSuggestions(text)).toBeNull();
		});

		it("percent-encodes a configured ssh host with reserved characters while matching a raw query", async () => {
			const result: CapabilityResult<SSHHost> = {
				items: [
					{
						name: "alice@prod",
						host: "10.0.0.9",
						_source: { provider: "ssh-json", providerName: "SSH Config", path: "/x", level: "user" },
					},
				],
				all: [],
				warnings: [],
				providers: [],
			} as unknown as CapabilityResult<SSHHost>;
			vi.spyOn(capability, "loadCapability").mockResolvedValue(result as CapabilityResult<unknown>);
			const suggestions = await getInternalUrlSuggestions(
				"ssh://alice@pr",
				"/tmp/proj",
				new AbortController().signal,
			);
			// Inserted value is percent-encoded so the URL stays well-formed; the label
			// keeps the human-readable name and the raw query still fuzzy-matches.
			expect(suggestions?.items[0]).toMatchObject({ value: "ssh://alice%40prod", label: "alice@prod" });
		});
	});

	describe("router.complete dispatch", () => {
		it("returns candidates for a completion-capable scheme", async () => {
			const candidates = await InternalUrlRouter.instance().complete("rule", "");
			expect(candidates?.map(c => c.value).sort()).toEqual(["python", "style"]);
		});

		it.each(["issue", "bogus"])("returns no candidates for scheme %s", async scheme => {
			expect(await InternalUrlRouter.instance().complete(scheme, "")).toBeNull();
		});
	});

	it("replaces the token in place, moving the cursor past the added space", () => {
		const prefix = "skill://hum";
		const inserted = "look at skill://humanizer ";
		const result = applyInternalUrlCompletion(
			["look at skill://hum and more"],
			0,
			"look at skill://hum".length,
			{ value: "skill://humanizer", label: "humanizer" },
			prefix,
		);
		expect(result.lines).toEqual([`${inserted} and more`]);
		expect(result.cursorCol).toBe(inserted.length);
	});

	it.each([
		["skill://hum", true],
		["@src/foo", false],
	])("classifies the prefix %s", (prefix, expected) => {
		expect(isInternalUrlPrefix(prefix)).toBe(expected);
	});

	it("completes an internal URL through the editor autocomplete provider", async () => {
		const provider = new PromptActionAutocompleteProvider([], process.cwd(), []);
		const line = "look at skill://hum";
		const result = (await provider.getSuggestions([line], 0, line.length))!;
		expect(result.prefix).toBe("skill://hum");
		expect(result.items.map(i => i.value)).toEqual(["skill://humanizer"]);
		expect(provider.applyCompletion([line], 0, line.length, result.items[0]!, result.prefix).lines).toEqual([
			"look at skill://humanizer ",
		]);
	});
});
