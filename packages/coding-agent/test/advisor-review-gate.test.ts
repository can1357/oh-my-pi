import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { judgeAdvisorReview } from "@oh-my-pi/pi-coding-agent/advisor/review-gate";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const JEV = {
	id: "jev-preview",
	name: "JEV Preview",
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "https://judge.example.test/",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model<Api>;

const LOCAL = getBundledModel("local", "qwen2.5-1.5b");
if (!LOCAL) throw new Error("Expected bundled local judge model");

const UPDATE = "ran `bun test`; 3 failures in sync engine";

function gate(mode: "off" | "auto" | "on", judge: Model<Api>, others: Model<Api>[] = []) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("typesafe", "ts-key");
	const registry = new ModelRegistry(authStorage, "/nonexistent/advisor-review-gate-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue([judge, ...others]);
	const settings = Settings.isolated({
		"advisor.judgeGate": mode,
		modelRoles: { judge: `${judge.provider}/${judge.id}` },
	});
	return judgeAdvisorReview(UPDATE, { settings, registry, sessionId: "s", timeoutMs: 4_000 });
}

/** Serve one System One reply with the concern at `p`. */
function serveJudge(p: number, model = "jev-1.16.0") {
	return vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async () =>
			Response.json({
				model,
				answers: { concern: { type: "noul", noul: p } },
				usage: { input_tokens: 8, output_tokens: 4 },
			}),
		),
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("advisor.judgeGate", () => {
	it.each([
		["holds when the concern is under the cutoff", 0.24, false],
		["reviews when the concern reaches the cutoff", 0.25, true],
	] as const)("auto with Jev %s", async (_label, p, review) => {
		serveJudge(p);
		expect(await gate("auto", JEV)).toBe(review);
	});

	it("auto without a native judge reviews ungated and asks no judge", () => {
		const complete = vi.spyOn(tinyModelClient, "complete").mockResolvedValue("no");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(gate("auto", LOCAL)).toBeUndefined();
		expect(complete).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("auto asks Jev 1.16 even when the judge role names another Jev", async () => {
		const fetchSpy = serveJudge(0.01);
		const jev = (id: string) => ({ ...JEV, id }) as Model<Api>;

		await gate("auto", jev("jev-1.14.0"), [jev("jev-1.16.0")]);
		const asked = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model);
		expect(asked).toEqual(["jev-1.16.0"]);
	});

	it("auto with another native judge reviews ungated and asks no judge", () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(gate("auto", { ...JEV, id: "drex-max-v2" } as Model<Api>)).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("auto reviews a low score that another model answered", async () => {
		serveJudge(0.01, "drex-max-v2");
		expect(await gate("auto", JEV)).toBe(true);
	});

	it("on gates with a prompted judge, holding on its one-hot no", async () => {
		const complete = vi.spyOn(tinyModelClient, "complete").mockResolvedValue("no");

		expect(await gate("on", LOCAL)).toBe(false);
		expect(complete).toHaveBeenCalled();
	});

	it("off asks no judge", () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(gate("off", JEV)).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
