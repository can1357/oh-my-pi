import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	browserDocumentation,
	createBrowserPreludeDefinition,
} from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import { cfgBrowserCdpUrl } from "@oh-my-pi/pi-coding-agent/tools/browser/settings";

const X11_NOTE = "On Linux under X11";

function preludeDefinition(settings = Settings.isolated()) {
	return createBrowserPreludeDefinition({ settings } as ToolSession, { invoke: async () => ({ content: [] }) });
}

/** Identifiers inside the code spans of a Markdown document (`tab.click(selector)` → tab, click, selector). */
function codeIdentifiers(markdown: string): Set<string> {
	const names = new Set<string>();
	for (const [, block, inline] of markdown.matchAll(/```\n([\s\S]*?)```|`([^`\n]+)`/g)) {
		const span = block ?? inline;
		if (span.startsWith("help://")) continue;
		for (const [name] of span.matchAll(/[A-Za-z_$][\w$]*/g)) names.add(name);
	}
	return names;
}

describe("browser documentation", () => {
	it("carries the Linux X11 click note on Linux hosts and for a configured browser on another machine", () => {
		const docs = (cdpUrl: string | undefined, platform: NodeJS.Platform) =>
			browserDocumentation(Settings.isolated(cdpUrl ? { "browser.cdpUrl": cdpUrl } : {}), { platform });
		expect(docs(undefined, "linux")).toContain(X11_NOTE);
		expect(docs("http://10.0.0.5:9222", "darwin")).toContain(X11_NOTE);
		const local = docs("http://127.0.0.1:9222", "darwin");
		expect(local).not.toContain(X11_NOTE);
		expect(local).not.toContain("{{");
	});

	// Off Linux the note depends on the settings alone, so a settings change shows in the next read.
	it.skipIf(process.platform === "linux")("follows a browser.cdpUrl change after the prelude was built", () => {
		const settings = Settings.isolated();
		const definition = preludeDefinition(settings);
		expect(definition.documentation).not.toContain(X11_NOTE);
		expect(definition.guidance ?? "").not.toContain(X11_NOTE);
		cfgBrowserCdpUrl.set(settings, "http://10.0.0.5:9222");
		expect(definition.documentation).toContain(X11_NOTE);
		expect(definition.guidance).toContain(X11_NOTE);
		expect(definition.guidance).toContain("# Browser user sessions");
	});

	// The core arrives in a hidden session message; the full doc stays the `help://eval/browser` topic. Every name
	// the core uses must be in the full doc, so a rename there cannot leave the core stale.
	it("core documentation names only helpers, options and parameters the full doc names, act helpers on or off", () => {
		for (const act of ["on", "off"] as const) {
			const definition = preludeDefinition(Settings.isolated({ "act.enabled": act }));
			const full = codeIdentifiers(definition.documentation);
			const core = codeIdentifiers(definition.firstCallDocumentation ?? "");
			expect(core.size).toBeGreaterThan(0);
			expect([...core].filter(name => !full.has(name))).toEqual([]);
			expect(full.has("act")).toBe(act === "on");
		}
	});
});
