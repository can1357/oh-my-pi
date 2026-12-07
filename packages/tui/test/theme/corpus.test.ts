import { expect, it } from "bun:test";
import * as path from "node:path";
import { CORPUS_DIR, hasCorpus } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/index";

const KEYS: Record<"dark" | "light", readonly string[]> = {
	dark: [
		"muted",
		"dim",
		"accent",
		"success",
		"error",
		"warning",
		"toolOutput",
		"customMessageLabel",
		"thinkingHigh",
		"statusLineCost",
		"statusLineModel",
		"statusLinePath",
		"statusLineGitDirty",
		"strong",
		"em",
		"path",
		"path dim",
		"ins num",
		"del num",
		"mono dim",
		"mono accent",
		"dim em",
		"accent strong",
		"muted strong",
		"success strong",
		"customMessageLabel strong",
		"toolTitle strong",
	],
	light: [
		"muted",
		"dim",
		"accent",
		"success",
		"error",
		"warning",
		"toolOutput",
		"thinkingHigh",
		"strong",
		"path",
		"path dim",
		"dim mono",
		"toolTitle strong",
	],
};

interface Span {
	readonly t: string;
	readonly s: string;
}

function collectSpans(node: unknown, out: Span[]): void {
	if (Array.isArray(node)) {
		for (const child of node) collectSpans(child, out);
		return;
	}
	if (typeof node !== "object" || node === null) return;
	const record = node as Record<string, unknown>;
	if (typeof record.t === "string" && typeof record.s === "string") out.push({ t: record.t, s: record.s });
	for (const key in record) collectSpans(record[key], out);
}

type CorpusStage = { readonly native: unknown; readonly rows: Record<string, readonly string[]> };

async function findMissingTokens(themeName: "dark" | "light"): Promise<string[]> {
	const theme = loadThemeSync(themeName);
	const wanted = new Set(KEYS[themeName]);
	for await (const file of new Bun.Glob(`**/*.${themeName}.json`).scan(CORPUS_DIR)) {
		let data: { stages?: readonly CorpusStage[] };
		try {
			data = await Bun.file(path.join(CORPUS_DIR, file)).json();
		} catch {
			continue; // a fixture being recaptured right now
		}
		let native: unknown;
		for (const stage of data.stages ?? []) {
			if (stage.native !== "same") native = stage.native;
			const spans: Span[] = [];
			collectSpans(native, spans);
			let rows: string | undefined;
			for (const { t, s } of spans) {
				if (!wanted.has(s) || t.trim().length < 2) continue;
				rows ??= Object.values(stage.rows).flat().join("\n");
				if (rows.includes(theme.style(s, t))) wanted.delete(s);
			}
		}
		if (wanted.size === 0) break;
	}
	return [...wanted];
}

it.skipIf(!hasCorpus()).each(["dark", "light"] as const)("matches %s theme's recorded span bytes", async themeName => {
	expect(await findMissingTokens(themeName)).toEqual([]);
});
