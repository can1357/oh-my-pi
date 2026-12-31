/**
 * Once a refresh finally fails, Hindsight keeps the old mental model until an explicit refresh succeeds:
 * automatic refreshes stop. Without a warning the session keeps using the outdated model unnoticed.
 */

import { describe, expect, it, vi } from "bun:test";
import {
	HindsightApi,
	type MentalModelListResponse,
	type MentalModelSummary,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import {
	MENTAL_MODEL_FIRST_TURN_DEADLINE_MS,
	summarizeMentalModel,
} from "@oh-my-pi/pi-coding-agent/hindsight/mental-models";
import { HINDSIGHT_NOTICE_SOURCE, HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useSessionHarness } from "./helpers/agent-session-9";
import { hindsightConfig } from "./helpers/Ucodingagen27";

type Notice = Extract<AgentSessionEvent, { type: "notice" }>;
type ModelList = () => MentalModelSummary[] | Promise<MentalModelSummary[]>;

class ListingHindsightApi extends HindsightApi {
	constructor(readonly items: ModelList) {
		super({ baseUrl: "http://localhost" });
	}

	override async listMentalModels(): Promise<MentalModelListResponse> {
		return { items: await this.items() };
	}
}

const harness = useSessionHarness();

const EARLIER = "2026-12-22T10:00:00.000000+00:00";
const LATER = "2026-12-22T11:00:00.000000+00:00";

function model(id: string, extra: Partial<MentalModelSummary> = {}): MentalModelSummary {
	return { id, bank_id: "b", name: id, content: "guidance", last_refreshed_at: EARLIER, ...extra };
}

function makeSession(items: ModelList, recallTags?: string[]) {
	const notices: Notice[] = [];
	const { session } = harness.create();
	session.subscribe(event => {
		if (event.type === "notice") notices.push(event);
	});
	const state = new HindsightSessionState({
		sessionId: "s",
		client: new ListingHindsightApi(items),
		bankId: "b",
		recallTags,
		config: hindsightConfig({ autoRetain: false, mentalModelsEnabled: true, mentalModelAutoSeed: false }),
		session,
		banksSet: new Set(["b"]),
	});
	const turn = async () => {
		await state.beforeAgentStartPrompt("hello");
		return notices.splice(0);
	};
	return { state, notices, turn };
}

describe("paused Hindsight mental models", () => {
	it("warns on the first turn, once per failure, and again after a new failure", async () => {
		let failedAt = LATER;
		const { state, notices, turn } = makeSession(() => [model("conventions", { last_refresh_failed_at: failedAt })]);
		await state.runMentalModelLoad({ bankId: "b" });
		// The interface subscribes after startup; a notice emitted during the load would be lost.
		expect(notices).toEqual([]);

		const [notice, ...rest] = await turn();
		expect(rest).toEqual([]);
		expect(notice).toMatchObject({ level: "warning", source: HINDSIGHT_NOTICE_SOURCE });
		expect(notice.message).toContain('Mental model "conventions"');
		expect(notice.message).toContain("/memory mm refresh conventions");

		await state.reloadMentalModels();
		expect(await turn()).toEqual([]);

		failedAt = "2026-12-22T12:00:00.000000+00:00";
		await state.reloadMentalModels();
		expect(await turn()).toHaveLength(1);
	});

	it("reports only visible models that are still paused, including one that never got content", async () => {
		const { state, turn } = makeSession(
			() => [
				model("healthy"),
				model("recovered", { last_refresh_failed_at: EARLIER, last_refreshed_at: LATER }),
				model("foreign", { last_refresh_failed_at: LATER, tags: ["project:other"] }),
				model("stale", { last_refresh_failed_at: LATER, tags: ["project:mine"] }),
				model("never-built", { last_refresh_failed_at: LATER, last_refreshed_at: null, content: "" }),
			],
			["project:mine"],
		);
		await state.runMentalModelLoad({ bankId: "b" });

		const notices = await turn();
		expect(notices).toHaveLength(1);
		expect(notices[0].message).toContain('"stale", "never-built"');
		for (const id of ["healthy", "recovered", "foreign"]) expect(notices[0].message).not.toContain(id);
	});

	it("still warns when the list arrives after the first-turn deadline, without adopting the late block", async () => {
		vi.useFakeTimers();
		try {
			const list = Promise.withResolvers<MentalModelSummary[]>();
			const { state, turn } = makeSession(() => list.promise);
			const load = state.runMentalModelLoad({ bankId: "b" });
			vi.advanceTimersByTime(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS);
			await load;
			expect(await turn()).toEqual([]);

			list.resolve([model("late", { last_refresh_failed_at: LATER })]);
			for (let i = 0; i < 10; i++) await Promise.resolve();
			const notices = await turn();
			expect(notices).toHaveLength(1);
			expect(notices[0].message).toContain("/memory mm refresh late");
			expect(state.mentalModelsSnippet).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ name: "warn about a model that has resumed", older: LATER, newer: null, warnings: 0 },
		{ name: "hide a newer failure", older: null, newer: LATER, warnings: 1 },
	])("does not let an older load that finishes last $name", async ({ older, newer, warnings }) => {
		const items = (failedAt: string | null) => [model("m", { last_refresh_failed_at: failedAt })];
		const slow = Promise.withResolvers<MentalModelSummary[]>();
		const responses = [slow.promise, Promise.resolve(items(newer))];
		const { state, turn } = makeSession(() => responses.shift()!);

		const olderLoad = state.reloadMentalModels();
		await state.reloadMentalModels();
		slow.resolve(items(older));
		await olderLoad;
		expect(await turn()).toHaveLength(warnings);
	});

	it("drops an older list once a newer load has started, even if the newer one is still pending", async () => {
		vi.useFakeTimers();
		try {
			const startup = Promise.withResolvers<MentalModelSummary[]>();
			const afterNew = Promise.withResolvers<MentalModelSummary[]>();
			const responses = [startup.promise, afterNew.promise];
			const { state, turn } = makeSession(() => responses.shift()!);
			const load = state.runMentalModelLoad({ bankId: "b" });
			vi.advanceTimersByTime(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS);
			await load;

			// The model was refreshed by hand, then `/new` asked for a fresh list that also misses the deadline.
			state.beginMentalModelsTranscriptReload();
			vi.advanceTimersByTime(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS);
			await state.mentalModelsLoadPromise;

			startup.resolve([model("m", { last_refresh_failed_at: LATER })]);
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(await turn()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("drops a list that was not shown yet once a newer load starts", async () => {
		vi.useFakeTimers();
		try {
			const afterNew = Promise.withResolvers<MentalModelSummary[]>();
			const responses = [Promise.resolve([model("m", { last_refresh_failed_at: LATER })]), afterNew.promise];
			const { state, turn } = makeSession(() => responses.shift()!);
			await state.runMentalModelLoad({ bankId: "b" });

			state.beginMentalModelsTranscriptReload();
			vi.advanceTimersByTime(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS);
			await state.mentalModelsLoadPromise;
			expect(await turn()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not suggest a command for an id the command would cut at a space", async () => {
		const { state, turn } = makeSession(() => [model("team notes", { last_refresh_failed_at: LATER })]);
		await state.runMentalModelLoad({ bankId: "b" });

		const [notice] = await turn();
		expect(notice.message).toContain('"team notes"');
		expect(notice.message).not.toContain("/memory mm refresh team");
		expect(notice.message).toContain("Hindsight UI or API");
	});

	it("suggests no command when none of the ids work in it", async () => {
		const { state, turn } = makeSession(() =>
			["my model", "team notes"].map(id => model(id, { last_refresh_failed_at: LATER })),
		);
		await state.runMentalModelLoad({ bankId: "b" });

		const [notice] = await turn();
		expect(notice.message).not.toContain("/memory mm refresh");
		expect(notice.message).toContain("Hindsight UI or API");
	});

	it("says which ids need the UI when only some of them work in the command", async () => {
		const { state, turn } = makeSession(() =>
			["conventions", "team notes"].map(id => model(id, { last_refresh_failed_at: LATER })),
		);
		await state.runMentalModelLoad({ bankId: "b" });

		const [notice] = await turn();
		expect(notice.message).toContain("/memory mm refresh <id>");
		expect(notice.message).toContain("Hindsight UI or API");
	});

	it("does not claim automatic refreshes for a model that has none", async () => {
		const manual = model("manual", {
			last_refresh_failed_at: LATER,
			trigger: { refresh_after_consolidation: false },
		});
		const { state, turn } = makeSession(() => [manual]);
		await state.runMentalModelLoad({ bankId: "b" });

		const [notice] = await turn();
		expect(notice.message).toContain("last refresh failed");
		expect(notice.message).not.toContain("automatic");
		expect(summarizeMentalModel(manual)).toContain("last refresh failed");
		expect(summarizeMentalModel(manual)).not.toContain("automatic");
	});

	it("points to the full list when the ids do not fit the notice", async () => {
		const ids = Array.from({ length: 20 }, (_, i) => `project-conventions-${i}`);
		const { state, turn } = makeSession(() => ids.map(id => model(id, { last_refresh_failed_at: LATER })));
		await state.runMentalModelLoad({ bankId: "b" });

		const [notice] = await turn();
		expect(notice.message).toContain("20 mental models");
		expect(notice.message).not.toContain("project-conventions-19");
		expect(notice.message).toContain("/memory mm list");
	});

	it("marks a model whose last refresh failed in the inventory", () => {
		expect(summarizeMentalModel(model("a", { last_refresh_failed_at: LATER }))).toContain("last refresh failed");
		expect(summarizeMentalModel(model("a"))).not.toContain("failed");
	});
});
