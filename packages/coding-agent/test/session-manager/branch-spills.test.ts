import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { planProgressiveShake, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core/compaction";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { shakePlanDelta } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import type { SpotlightDetails } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import { parseSpillUrl, spillUrl, spillUrlIds, TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

/** Which text a kept result's `local://N.log` names lead to once its session was branched, forked or resumed. */
describe("spill names of kept shaped results", () => {
	let dir: TempDir;
	const managers: SessionManager[] = [];

	beforeEach(() => {
		dir = TempDir.createSync("omp-branch-spills-");
	});
	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.close();
		dir.removeSync();
	});

	function track(manager: SessionManager): SessionManager {
		managers.push(manager);
		return manager;
	}

	/** Append a shaped result the model reads as `shown`; returns its entry id. */
	function append(manager: SessionManager, text: string, shown: string, trace: Partial<SpotlightDetails>): string {
		const spotlight: SpotlightDetails = {
			tool: "bash",
			steps: ["window"],
			inChars: text.length,
			outChars: text.length + 4,
			inTokens: 10,
			outTokens: 5,
			savedTokens: 5,
			...trace,
		};
		return manager.appendMessage({
			role: "toolResult",
			toolCallId: text,
			toolName: "bash",
			content: [{ type: "text", text: shown }],
			details: { spotlight },
			isError: false,
			timestamp: 1,
		});
	}

	/** Record a held-out result, whose trace names two spills; returns its entry id and both names. */
	async function record(manager: SessionManager, text: string) {
		const url = spillUrl((await manager.saveArtifact(text))!);
		const shapedUrl = spillUrl((await manager.saveArtifact(`${text} cut`))!);
		const entry = append(manager, text, text, {
			holdout: true,
			original: { url, shapedUrl, lines: 1, start: 1, heat: "9", kept: [[1, 1]] },
		});
		return { entry, names: [url, shapedUrl] };
	}

	/**
	 * Record a cut test run whose output had spilled before shaping: its trace names that spill, the markers in its
	 * text name the log shaping saved after it. Returns its entry id and both names.
	 */
	async function recordTestRun(manager: SessionManager, text: string) {
		const url = spillUrl((await manager.saveArtifact(text))!);
		const log = spillUrl((await manager.saveArtifact(`${text} log`))!);
		const entry = append(manager, text, `… [40 lines: read ${log}:1-40]\n1 failed`, {
			steps: ["tests"],
			original: { url, lines: 41, start: 1, heat: "", kept: [[41, 41]] },
		});
		return { entry, names: [url, log] };
	}

	/** Shake every result out of the model's context, as a compaction does; returns the recovery names it reads now. */
	async function shake(manager: SessionManager): Promise<string[]> {
		const artifactId = await manager.saveArtifact("shaken");
		const plan = planProgressiveShake(manager.getBranch(), new Tokenizer(), RESCUE_SHAKE_CONFIG, { artifactId });
		await manager.appendShakeDelta(shakePlanDelta(plan.items));
		return recoveryNames(manager);
	}

	/** The spills that the results name in the text the model reads. */
	const recoveryNames = (manager: SessionManager): string[] =>
		manager.getModelBranch().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
			return entry.message.content.flatMap(block =>
				block.type === "text" ? spillUrlIds(block.text).map(id => spillUrl(id)) : [],
			);
		});

	async function started(): Promise<SessionManager> {
		const manager = track(SessionManager.create(dir.path(), dir.path()));
		manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		manager.appendMessage(makeAssistantMessage());
		await manager.ensureOnDisk();
		return manager;
	}

	const reopen = async (manager: SessionManager): Promise<SessionManager> => {
		const file = manager.getSessionFile()!;
		await manager.close();
		return track(await SessionManager.open(file, dir.path()));
	};

	const texts = (manager: SessionManager, names: readonly string[]) =>
		Promise.all(
			names.map(async name => {
				const file = await manager.getArtifactPath(String(parseSpillUrl(name)));
				return file === null ? null : await Bun.file(file).text();
			}),
		);

	it.each([{ resumed: false }, { resumed: true }])(
		"leads nowhere after a branch without its spills (resumed first: $resumed)",
		async ({ resumed }) => {
			let manager = await started();
			const kept = await record(manager, "kept");
			const dropped = await record(manager, "dropped");
			manager.createBranchedSession(kept.entry, { trigger: "btw" });
			if (resumed) manager = await reopen(manager);
			const added = await record(manager, "new");
			expect(await texts(manager, kept.names)).toEqual([null, null]);
			// Rows of the part left out stay on screen until the transcript is rebuilt.
			if (!resumed) expect(await texts(manager, dropped.names)).toEqual([null, null]);
			expect(await texts(manager, added.names)).toEqual(["new", "new cut"]);
			manager = await reopen(manager);
			const later = await record(manager, "later");
			expect(await texts(manager, [...kept.names, ...added.names, ...later.names])).toEqual([
				null,
				null,
				"new",
				"new cut",
				"later",
				"later cut",
			]);
		},
	);

	it.each([{ resumed: false }, { resumed: true }])(
		"leads nowhere when only the markers of a kept cut name the spill (resumed first: $resumed)",
		async ({ resumed }) => {
			let manager = await started();
			const kept = await recordTestRun(manager, "kept");
			manager.createBranchedSession(kept.entry, { trigger: "btw" });
			if (resumed) manager = await reopen(manager);
			const added = await record(manager, "new");
			expect(await texts(manager, [...kept.names, ...added.names])).toEqual([null, null, "new", "new cut"]);
		},
	);

	it.each([{ resumed: false }, { resumed: true }])(
		"leads nowhere when a shake put the name into a kept result's text (resumed first: $resumed)",
		async ({ resumed }) => {
			let manager = await started();
			await record(manager, "kept line of output\n".repeat(50));
			const names = await shake(manager);
			expect(await texts(manager, names)).toEqual(["shaken"]);
			manager.createBranchedSession(manager.getLeafId()!, { trigger: "btw" });
			if (resumed) manager = await reopen(manager);
			const added = await record(manager, "new");
			expect(recoveryNames(manager)).toEqual(names);
			expect(await texts(manager, [...names, ...added.names])).toEqual([null, "new", "new cut"]);
		},
	);

	it("leads nowhere after a branch at a result another writer added to the session file", async () => {
		const manager = await started();
		await record(manager, "ours");
		await manager.flush();
		const other = track(await SessionManager.open(manager.getSessionFile()!, dir.path()));
		const theirs = await record(other, "theirs");
		await other.close();
		// Meets the other writer's entry and keeps it as a side branch.
		await manager.rewriteEntries();
		manager.createBranchedSession(theirs.entry, { trigger: "btw" });
		const added = await record(manager, "new");
		expect(await texts(manager, [...theirs.names, ...added.names])).toEqual([null, null, "new", "new cut"]);
	});

	it("still gives each new spill its own name after a result quoted one numbered past any session's", async () => {
		let manager = await started();
		append(manager, "quoted", `see ${spillUrl("99999999999999999999")}`, {});
		manager = await reopen(manager);
		const added = await record(manager, "new");
		expect(await texts(manager, added.names)).toEqual(["new", "new cut"]);
	});

	it("leads nowhere after a branch of a session without a file", async () => {
		const manager = track(SessionManager.inMemory(dir.path()));
		manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		const kept = await record(manager, "kept");
		manager.createBranchedSession(kept.entry, { copyArtifacts: true });
		const added = await record(manager, "new");
		expect(await texts(manager, [...kept.names, ...added.names])).toEqual([null, null, "new", "new cut"]);
	});

	it("keeps its text through a branch or fork that copies the spills", async () => {
		const manager = await started();
		const kept = await record(manager, "kept");
		manager.createBranchedSession(kept.entry, { copyArtifacts: true });
		const added = await record(manager, "new");
		expect(await texts(manager, [...kept.names, ...added.names])).toEqual(["kept", "kept cut", "new", "new cut"]);
		await manager.flush();
		const forked = track(await SessionManager.forkFrom(manager.getSessionFile()!, dir.path(), dir.path()));
		const later = await record(forked, "later");
		expect(await texts(forked, [...kept.names, ...added.names, ...later.names])).toEqual([
			"kept",
			"kept cut",
			"new",
			"new cut",
			"later",
			"later cut",
		]);
	});

	it("leads nowhere after a fork made without the spills", async () => {
		const manager = await started();
		const kept = await record(manager, "kept");
		await manager.flush();
		const forked = track(
			await SessionManager.forkFrom(manager.getSessionFile()!, dir.path(), dir.path(), undefined, {
				copyArtifacts: false,
			}),
		);
		await record(forked, "new");
		expect(await texts(forked, kept.names)).toEqual([null, null]);
	});

	it("is not reused for a missing spill, also after a move to another point of the tree", async () => {
		let manager = await started();
		const root = manager.getLeafId()!;
		const left = await record(manager, "left");
		for (const name of left.names) await fs.rm((await manager.getArtifactPath(String(parseSpillUrl(name))))!);
		manager.branch(root);
		manager.appendMessage(makeAssistantMessage());
		manager = await reopen(manager);
		const added = await record(manager, "new");
		manager.branch(left.entry);
		expect(await texts(manager, [...left.names, ...added.names])).toEqual([null, null, "new", "new cut"]);
	});
});
