/**
 * The status line's facts in the native composer, against the `composer/surface`
 * corpus (default preset over the capture's session): the context meter, the
 * extras bar, the usage text and the model chip's label, wherever a stage shows them.
 */
import { expect, test } from "bun:test";
import { createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import type { StatusLineSegmentOptions, StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import type { ComposerPendingCompaction } from "../../../src/ui/composer/composer";
import { composerFacts } from "../../../src/ui/status/composer-facts";
import type { StatusFacts } from "../../../src/ui/status/facts";
import type { ComposerBarItem } from "../../../src/config/status-line-schema";
import { corpusStatusFacts } from "./fixture";

interface NativeNode {
	readonly k: string;
	readonly key?: string;
	readonly p?: Record<string, unknown>;
	readonly c?: readonly NativeNode[];
}

test("the native composer cache fact describes the next message only when cache status is known", () => {
	const env = corpusEnvironment("dark");
	createRoot(dispose => {
		try {
			const base = corpusStatusFacts();
			const facts = signal<StatusFacts>(base);
			const { extras } = composerFacts({ settings: () => ({ preset: "default" }), items: () => ["cache"], facts });
			if (!isUiNode(extras)) throw new Error("Expected the composer extras node");
			const native = () => describeTree(extras, env);
			expect(native()).not.toHaveProperty("c");

			const cache = {
				inferred: true,
				touchedAt: base.now,
				ttlMs: 300_000,
				expiresAt: base.now + 300_000,
				cachedTokens: 42,
				nextTokens: 60,
				tier: "short",
			} as const;
			facts.set({ ...base, promptCache: { ...cache, state: "warm" } });
			const warm = (native() as NativeNode).c?.[0];
			const [warmHead] = ((warm?.p?.title as string | undefined) ?? "").split("\n");
			expect(warmHead).toStartWith("Likely cached until ");
			expect(warm).toMatchObject({
				k: "seg",
				key: "cache",
				p: { role: "omp.composer.cache", side: "right", aria: warmHead, actions: { click: "status.cache" } },
			});
			expect(warm?.p?.hovercard).toMatchObject({
				k: "col",
				p: { role: "omp.composer.cache.card" },
				c: [
					{ k: "text", p: { text: warmHead } },
					{ k: "text", p: { spans: [{ t: "Next message reads ~42 from cache", s: "muted" }] } },
				],
			});

			// Without a tracked lifetime (logged-in Codex) the card reports the last reply, never a future read.
			const { ttlMs: _ttl, expiresAt: _expires, ...untracked } = cache;
			const lastMiss = expect.stringMatching(/last\b.*\b0\b.*\b58\b/i);
			const nextUnknown = expect.stringMatching(/next\b.*\b60\b.*unknown/i);
			facts.set({
				...base,
				promptCache: { ...untracked, state: "warm", lastReply: { cachedTokens: 0, promptTokens: 58 } },
			});
			const missed = (native() as NativeNode).c?.[0];
			expect(missed?.p?.tone).toBe("warning");
			expect(missed?.p?.title).toEqual(lastMiss);
			expect(missed?.p?.title).toEqual(nextUnknown);
			expect(missed?.p?.hovercard).toMatchObject({
				c: [
					{ k: "text", p: { spans: [{ t: lastMiss, s: "warning" }] } },
					{ k: "text", p: { spans: [{ t: nextUnknown, s: "muted" }] } },
				],
			});
			facts.set({ ...base, promptCache: { ...untracked, state: "warm" } });
			const unverified = (native() as NativeNode).c?.[0];
			expect(unverified?.p).not.toHaveProperty("tone");
			expect(unverified?.p?.title).toContain("unverified");
			expect(unverified?.p?.title).not.toContain("no expiry");

			facts.set({ ...base, promptCache: { ...cache, state: "cold", reason: { kind: "expired", at: base.now } } });
			const cold = (native() as NativeNode).c?.[0];
			expect(cold?.p?.title).toBe("Not cached — expired\nNext message re-sends ~60");
			expect(cold?.p?.hovercard).toMatchObject({
				k: "col",
				p: { role: "omp.composer.cache.card" },
				c: [
					{ k: "text", p: { spans: [{ t: "Not cached — expired", s: "warning" }] } },
					{ k: "text", p: { spans: [{ t: "Next message re-sends ~60", s: "muted" }] } },
				],
			});
			facts.set(base);
			expect(native()).not.toHaveProperty("c");
		} finally {
			dispose();
		}
	});
});

test("a goal's budget outlasts the branch as the native composer bar narrows", () => {
	const env = corpusEnvironment("dark");
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({
				...corpusStatusFacts(),
				git: { branch: "main", status: { staged: 1, unstaged: 2, untracked: 0 }, pr: null },
				goal: {
					enabled: true,
					paused: false,
					status: "active",
					tokensUsed: 1200,
					tokenBudget: 5000,
					showBudget: true,
				},
			});
			const { extras } = composerFacts({ settings: () => ({ preset: "default" }), facts });
			if (!isUiNode(extras)) throw new Error("Expected the composer extras node");
			const segs = (describeTree(extras, env) as NativeNode).c ?? [];
			const priority = (key: string): number => {
				const value = segs.find(seg => seg.key === key)?.p?.priority;
				if (typeof value !== "number") throw new Error(`fact ${key} has no priority`);
				return value;
			};
			expect(priority("mode")).toBeGreaterThan(priority("git"));
		} finally {
			dispose();
		}
	});
});

test("the composer bar shows what composer.bar lists, in its order, and leaves out the rest", () => {
	const env = corpusEnvironment("dark");
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({
				...corpusStatusFacts(),
				git: { branch: "main", status: { staged: 1, unstaged: 2, untracked: 0 }, pr: null },
				plan: true,
			});
			const items = signal<readonly ComposerBarItem[]>(["git", "mode"]);
			const { extras, usage, hostChips } = composerFacts({
				settings: () => ({ preset: "default" }),
				items,
				facts,
			});
			if (!isUiNode(extras) || !isUiNode(usage)) throw new Error("Expected the composer extras and usage nodes");
			const segs = () => (describeTree(extras, env) as NativeNode).c ?? [];
			const priority = (key: string) => segs().find(seg => seg.key === key)?.p?.priority as number;
			const cost = () => (describeTree(usage, env) as NativeNode).p?.text;

			expect(segs().map(seg => seg.key)).toEqual(["git", "mode"]);
			expect(priority("git")).toBeGreaterThan(priority("mode"));
			expect(cost() ?? "").toBe("");
			expect(hostChips()).toEqual(["git"]);

			items.set(["mode", "path", "cost"]);
			expect(segs().map(seg => seg.key)).toEqual(["mode"]);
			expect(cost()).toBeTruthy();
			expect(hostChips()).toEqual(["place"]);
		} finally {
			dispose();
		}
	});
});

test("the composer names the profile for the host unless there is none or showProfile hides it", () => {
	createRoot(dispose => {
		try {
			const { profile: _profile, ...unnamed } = corpusStatusFacts();
			const facts = signal<StatusFacts>(unnamed);
			const settings = signal<StatusLineSettings>({ preset: "default" });
			const { profile } = composerFacts({ settings, facts });

			expect(profile()).toBe("");
			facts.set({ ...unnamed, profile: "work" });
			expect(profile()).toBe("work");
			settings.set({ preset: "default", segmentOptions: { pi: { showProfile: false } } });
			expect(profile()).toBe("");
			settings.set({ preset: "default" });
			expect(profile()).toBe("work");
		} finally {
			dispose();
		}
	});
});

test("the composer model chip keeps the user's model display options", () => {
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({
				...corpusStatusFacts(),
				model: { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "anthropic", thinking: true },
			});
			const label = (model: StatusLineSegmentOptions["model"]) =>
				composerFacts({
					settings: () => ({ preset: "default", segmentOptions: { model } }),
					facts,
				})
					.model()
					.map(span => span.t)
					.join("");
			expect(label({ showProvider: true })).toBe("Anthropic/Opus 4.8");
			expect(label({ showProvider: true, display: "id" })).toBe("anthropic/claude-opus-4-8");
		} finally {
			dispose();
		}
	});
});

test("the context meter marks a queued compaction at its target and hatches what it cuts", () => {
	const env = corpusEnvironment("dark");
	createRoot(dispose => {
		try {
			const base: StatusFacts = {
				...corpusStatusFacts(),
				context: { tokens: 150_000, window: 200_000, percent: 75 },
			};
			const facts = signal<StatusFacts>(base);
			const queue = (pendingCompaction?: ComposerPendingCompaction) => facts.set({ ...base, pendingCompaction });
			queue({ method: "spotlight", reason: "idle-timeout", targetTokens: 50_000 });
			const { context } = composerFacts({ settings: () => ({ preset: "default" }), facts });
			if (!isUiNode(context)) throw new Error("Expected the context meter node");
			const meter = () => (describeTree(context, env) as NativeNode).p;

			// 150k of 200k used, the target 50k: the mark at a quarter, the half past it hatched.
			expect(meter()).toMatchObject({
				value: 0.75,
				parts: [{ value: 0.25 }, { value: 0.5, hatch: true }],
				marks: [
					{
						at: 0.25,
						icon: "context.shrink",
						tone: "accent",
						title: "Spotlight to <50k tokens on send (cold resume) · ⌫ at start or click to cancel",
						act: "compaction.cancel",
					},
				],
			});

			// No target (a summary): the mark ends the fill, nothing hatched.
			queue({ method: "remote" });
			expect(meter()?.marks).toMatchObject([
				{ at: 0.75, title: "Server compaction on send · ⌫ at start or click to cancel" },
			]);
			expect(meter()?.parts).toBeUndefined();

			// Already under its target: marked there, nothing to hatch.
			queue({ method: "shake", reason: "model-switch", targetTokens: 200_000 });
			expect(meter()?.marks).toMatchObject([
				{ at: 1, title: "Shake to <200k tokens on send (model switch) · ⌫ at start or click to cancel" },
			]);
			expect(meter()?.parts).toBeUndefined();

			queue(undefined);
			expect(meter()?.marks).toBeUndefined();
		} finally {
			dispose();
		}
	});
});
