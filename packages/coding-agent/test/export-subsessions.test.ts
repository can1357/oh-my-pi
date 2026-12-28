import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { APP_NAME, removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { exportFromFile, exportSessionToHtml, type SessionData } from "../src/export/html";
import type { SessionHeader } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";
import { collectSubSessions } from "../src/session/sub-sessions";

function sessionJsonl(
	id: string,
	entryIds: string[],
	previousSessionFiles?: string[],
	cacheKeys?: Pick<SessionHeader, "providerPromptCacheKey" | "taskPromptCacheKey">,
): string {
	const timestamp = "2026-06-12T00:00:00.000Z";
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp,
		cwd: "/tmp",
		title: `Session ${id}`,
		previousSessionFiles,
		...cacheKeys,
	};
	const entries = entryIds.map((entryId, index) => ({
		type: "model_change",
		id: entryId,
		parentId: entryIds[index - 1] ?? null,
		timestamp,
		model: "test/model",
	}));
	return `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

async function readExportData(outputPath: string): Promise<SessionData> {
	return parseExportData(await Bun.file(outputPath).text());
}

function parseExportData(html: string): SessionData {
	const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
	expect(encoded).toBeDefined();
	return JSON.parse(Buffer.from(encoded!, "base64").toString("utf8")) as SessionData;
}

describe("collectSubSessions", () => {
	let root: string;
	let mainFile: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-subsessions-"));
		mainFile = path.join(root, "main.jsonl");
		await Bun.write(mainFile, sessionJsonl("main", ["m1"]));
	});

	afterEach(async () => {
		await removeWithRetries(root);
	});

	async function writeSubs(files: Record<string, string>): Promise<void> {
		await Promise.all(
			Object.entries(files).map(([name, text]) =>
				Bun.write(path.join(root, "main", name), name.endsWith(".gz") ? Bun.gzipSync(text) : text),
			),
		);
	}

	test("collects nested subagent sessions with parent links and leaf ids", async () => {
		await Bun.write(path.join(root, "main/Alpha.jsonl"), sessionJsonl("alpha", ["a1", "a2"]));
		await Bun.write(path.join(root, "main/Alpha/Child.jsonl"), sessionJsonl("child", ["c1"]));
		await Bun.write(path.join(root, "main/Beta.jsonl"), sessionJsonl("beta", ["b1"]));

		const subs = await collectSubSessions(mainFile);

		expect(Object.keys(subs).sort()).toEqual(["Alpha", "Alpha/Child", "Beta"]);
		expect(subs.Alpha).toMatchObject({ agentId: "Alpha", parent: null, leafId: "a2" });
		expect(subs.Alpha.entries.map(e => e.id)).toEqual(["a1", "a2"]);
		expect(subs.Alpha.header?.id).toBe("alpha");
		expect(subs["Alpha/Child"]).toMatchObject({ agentId: "Child", parent: "Alpha", leafId: "c1" });
		expect(subs.Beta).toMatchObject({ agentId: "Beta", parent: null, leafId: "b1" });
	});

	test("includes child transcripts saved in the active manager's backend in HTML", async () => {
		const storage = new MemorySessionStorage();
		await storage.writeText(mainFile, sessionJsonl("main", ["m1"]));
		await storage.writeText(path.join(root, "main", "Alpha.jsonl"), sessionJsonl("remote-alpha", ["a1"]));
		await writeSubs({ "Alpha.jsonl": sessionJsonl("local-alpha", ["unrelated"]) });
		const manager = await SessionManager.open(mainFile, undefined, storage, {
			initialCwd: root,
			suppressBreadcrumb: true,
		});
		try {
			const outputPath = await exportSessionToHtml(manager, undefined, path.join(root, "remote.html"));
			const { subSessions } = await readExportData(outputPath);
			expect(subSessions?.Alpha).toMatchObject({ header: { id: "remote-alpha" }, leafId: "a1" });
		} finally {
			await manager.close();
		}
	});

	test("selects the leaf a late completion-probe usage entry restored", async () => {
		const lateUsage = JSON.stringify({
			type: "model_usage",
			id: "probe",
			parentId: "a1",
			timestamp: "2026-06-12T00:00:02.000Z",
			activeLeafId: "a2",
			purpose: "task-completion-probe",
			usage: { cost: { total: 0.01 } },
		});
		await Bun.write(path.join(root, "main/Alpha.jsonl"), `${sessionJsonl("alpha", ["a1", "a2"])}${lateUsage}\n`);

		const subs = await collectSubSessions(mainFile);

		expect(subs.Alpha.leafId).toBe("a2");
	});

	test("omits internal routing and move history from standalone HTML and nested sessions", async () => {
		const mainPreviousPath = "/Users/private/main.jsonl";
		const subPreviousPath = "/Users/private/Alpha.jsonl";
		const mainKeys = { providerPromptCacheKey: "private-main-cache", taskPromptCacheKey: "private-parent:reviewer" };
		const subKeys = { providerPromptCacheKey: "private-sub-cache", taskPromptCacheKey: "private-parent:scout" };
		const mainJsonl = sessionJsonl("main", ["m1"], [mainPreviousPath], mainKeys);
		const subJsonl = sessionJsonl("alpha", ["a1"], [subPreviousPath], subKeys);
		const subFile = path.join(root, "main/Alpha.jsonl");
		await Bun.write(mainFile, mainJsonl);
		await Bun.write(subFile, subJsonl);
		const outputPath = path.join(root, "export.html");

		await exportFromFile(mainFile, { outputPath });

		const html = await Bun.file(outputPath).text();
		const data = parseExportData(html);
		const alpha = data.subSessions?.Alpha;
		expect(data.header?.previousSessionFiles).toBeUndefined();
		expect(alpha?.header?.previousSessionFiles).toBeUndefined();
		for (const header of [data.header, alpha?.header]) {
			expect(header?.providerPromptCacheKey).toBeUndefined();
			expect(header?.taskPromptCacheKey).toBeUndefined();
		}
		expect(JSON.stringify(data)).not.toContain("private-");
		expect(data.header?.id).toBe("main");
		expect(alpha?.header?.id).toBe("alpha");
		expect(data.trace).toMatchObject({
			title: "Session main",
			startedAt: Date.parse("2026-06-12T00:00:00.000Z"),
			summary: { requests: 0, subagents: 1 },
		});
		expect(await Bun.file(mainFile).text()).toBe(mainJsonl);
		expect(await Bun.file(subFile).text()).toBe(subJsonl);
		expect((await collectSubSessions(mainFile)).Alpha.header).toMatchObject(subKeys);
		expect(html).not.toContain(mainPreviousPath);
		expect(html).not.toContain(subPreviousPath);
	});

	test("leaves committed system prompts out of standalone HTML and nested sessions, keeping the tree", async () => {
		const committedHead = (id: string, parentId: string, prompt: string) =>
			`${JSON.stringify({
				type: "custom",
				id,
				parentId,
				timestamp: "2026-06-12T00:00:01.000Z",
				customType: "committed-head",
				data: { modelKey: "test\u0000model\u0000", systemPrompt: [prompt], wire: undefined },
			})}\n`;
		await Bun.write(mainFile, `${sessionJsonl("main", ["m1"])}${committedHead("mh", "m1", "private-main-rules")}`);
		await Bun.write(
			path.join(root, "main/Alpha.jsonl"),
			`${sessionJsonl("alpha", ["a1"])}${committedHead("ah", "a1", "private-sub-rules")}`,
		);
		const outputPath = path.join(root, "heads.html");

		await exportFromFile(mainFile, { outputPath });

		const data = await readExportData(outputPath);
		expect(JSON.stringify(data)).not.toContain("private-");
		expect(data.entries.find(entry => entry.id === "mh")).toMatchObject({ parentId: "m1" });
		expect(data.leafId).toBe("mh");
		expect(data.subSessions?.Alpha.entries.find(entry => entry.id === "ah")).toMatchObject({ parentId: "a1" });
	});

	for (const source of ["file", "manager"] as const) {
		test(`${source} export embeds nested trace snapshots and honors includeSubSessions`, async () => {
			const startedAt = Date.parse("2026-06-12T00:00:00.000Z");
			const timedSession = (id: string, offset: number) => {
				const timestamp = startedAt + offset;
				return `${sessionJsonl(id, [])}${JSON.stringify({
					type: "message",
					id: `${id}-model`,
					parentId: null,
					timestamp: new Date(timestamp + 3000).toISOString(),
					message: {
						role: "assistant",
						model: "test/model",
						provider: "test",
						api: "openai-completions",
						timestamp,
						completedAt: timestamp + 3000,
						duration: 3000,
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: `${id}-call`, name: "bash", arguments: { command: "pwd" } }],
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
						},
					},
				})}\n${JSON.stringify({
					type: "custom",
					id: `${id}-exit`,
					parentId: `${id}-model`,
					timestamp: new Date(timestamp + 5000).toISOString(),
					customType: "session_exit",
					data: {
						kind: "aborted",
						recordedAt: new Date(timestamp + 5000).toISOString(),
						pendingToolCalls: [{ toolCallId: `${id}-call`, toolName: "bash" }],
					},
				})}\n`;
			};
			await Bun.write(mainFile, timedSession("main", 1000));
			await writeSubs({
				"Alpha.jsonl.gz": timedSession("alpha", 2000),
				"Alpha/Child.jsonl.gz": `${timedSession("child", 3000)}{partial\n`,
				"Alpha/Child.jsonl.tombstone": "",
				"__advisor.reviewer.jsonl.gz": timedSession("advisor", 2500),
			});

			const exportWith = async (options: { outputPath: string; includeSubSessions: boolean }) => {
				if (source === "file") await exportFromFile(mainFile, options);
				else {
					const sm = await SessionManager.open(mainFile, undefined, undefined, { suppressBreadcrumb: true });
					await exportSessionToHtml(sm, undefined, options);
				}
				return readExportData(options.outputPath);
			};

			const data = await exportWith({ outputPath: path.join(root, `${source}.html`), includeSubSessions: true });
			expect(data.trace?.tracks.map(track => [track.id, track.parentId, track.file])).toEqual([
				["main", null, "main"],
				["Alpha", "main", "Alpha"],
				["Alpha/Child", "Alpha", "Alpha/Child"],
				["__advisor.reviewer", "main", "__advisor.reviewer"],
			]);
			expect(data.trace).toMatchObject({
				file: "main",
				title: "Session main",
				cwd: "/tmp",
				startedAt: startedAt + 1000,
				endedAt: startedAt + 8000,
				summary: { wallMs: 7000, requests: 4, toolCalls: 4, subagents: 3, totalTokens: 60 },
			});
			expect(data.trace?.tracks[2].spans.find(span => span.kind === "tool")).toMatchObject({
				start: startedAt + 6000,
				end: startedAt + 8000,
				unterminated: true,
			});
			expect(data.subSessions?.["Alpha/Child"]).toMatchObject({ aborted: true, malformedRecords: 1 });
			expect(data.trace?.tracks[3].label).toBe("Advisor");
			expect(data.subSessions?.["__advisor.reviewer"].entries.map(entry => entry.id)).toEqual([
				"advisor-model",
				"advisor-exit",
			]);
			expect(JSON.stringify(data.trace)).not.toContain(root);

			const mainOnly = await exportWith({
				outputPath: path.join(root, `${source}-main.html`),
				includeSubSessions: false,
			});
			expect(mainOnly.subSessions).toBeUndefined();
			expect(mainOnly.trace?.tracks.map(track => track.id)).toEqual(["main"]);
			expect(mainOnly.trace?.summary).toMatchObject({ requests: 1, toolCalls: 1, subagents: 0, totalTokens: 15 });
			expect(JSON.stringify(mainOnly)).not.toMatch(/(?:alpha|child|advisor)-model/);
		});
	}

	test("rejects a missing input without creating session or export files", async () => {
		const missingInput = path.join(root, "missing.jsonl");
		const outputPath = path.join(root, "export.html");

		await expect(exportFromFile(missingInput, { outputPath })).rejects.toThrow(`File not found: ${missingInput}`);
		expect(await Bun.file(missingInput).exists()).toBe(false);
		expect(await Bun.file(outputPath).exists()).toBe(false);
	});

	test("filters invalid transcripts, marks tombstones and does not recurse into a dot stem", async () => {
		await writeSubs({
			"..jsonl": sessionJsonl("dot", ["d1"]),
			"Killed.jsonl": sessionJsonl("killed", ["k1"]),
			"Killed.jsonl.tombstone": "",
			"Live.jsonl": sessionJsonl("live", ["l1"]),
			"Live.jsonl.123.bak": sessionJsonl("bak", ["x1"]),
			"corrupt.jsonl": "{not json\n",
			"empty.jsonl": "",
			"notes.md": "# notes\n",
		});
		const subs = await collectSubSessions(mainFile);
		expect(Object.keys(subs).sort()).toEqual([".", "Killed", "Live"]);
		expect(subs.Killed.aborted).toBe(true);
		expect(subs.Live.aborted).toBe(false);
	});

	test("keeps advisor and compressed transcript discovery opt-in", async () => {
		await writeSubs({
			"Scout.jsonl": sessionJsonl("scout", ["s1"]),
			"__advisor.jsonl": sessionJsonl("adv", ["v1"]),
			"__advisor.reviewer.jsonl": sessionJsonl("adv2", ["v2"]),
			"Scout/__advisor.jsonl": sessionJsonl("adv3", ["v3"]),
			"Archived.jsonl.gz": sessionJsonl("archived", ["g1"]),
		});

		const subs = await collectSubSessions(mainFile);
		expect(Object.keys(subs)).toEqual(["Scout"]);

		const complete = await collectSubSessions(mainFile, { includeAdvisors: true, includeCompressed: true });
		expect(Object.keys(complete)).toEqual([
			"Archived",
			"Scout",
			"Scout/__advisor",
			"__advisor",
			"__advisor.reviewer",
		]);
	});

	test("reports corrupt archived transcripts but not the change journal", async () => {
		await writeSubs({
			"Partial.jsonl.gz": `${sessionJsonl("partial", ["p1"])}{bad\n`,
			"NoHeader.jsonl.gz": '{"type":"message","id":"orphan"}\n',
			"Empty.jsonl.gz": "",
			"Current.jsonl": sessionJsonl("current", ["c1"]),
			"Current.jsonl.gz": sessionJsonl("old", ["old1"]),
			"changes.jsonl": '{"type":"change","agent":"Main","tool":"write"}\n',
			"changes.jsonl.zst": "zstd bytes",
		});
		const unreadable: string[] = [];

		const subs = await collectSubSessions(mainFile, {
			includeCompressed: true,
			onUnreadable: key => unreadable.push(key),
		});

		expect(Object.keys(subs)).toEqual(["Current", "Partial"]);
		expect(subs.Partial).toMatchObject({
			header: { id: "partial", title: "Session partial" },
			leafId: "p1",
			malformedRecords: 1,
		});
		expect(subs.Current.header?.id).toBe("current");
		expect(unreadable).toEqual(["NoHeader"]);
	});

	test("returns empty record when no subagent dir exists", async () => {
		expect(await collectSubSessions(mainFile)).toEqual({});
		expect(await collectSubSessions(path.join(root, "not-a-session"))).toEqual({});
	});
});

// Relative paths resolve against process cwd, so each export runs in a subprocess rooted at `root`.
describe("HTML export relative output paths", () => {
	let root: string;
	let mainFile: string;

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-export-paths-")));
		mainFile = path.join(root, "main.jsonl");
		await Bun.write(mainFile, sessionJsonl("main", ["m1"]));
	});

	afterEach(async () => {
		await removeWithRetries(root);
	});

	test.each([
		["the default filename", undefined, `${APP_NAME}-session-main.html`],
		["a path that normalizes to cwd", "sub/../export.html", "export.html"],
	])("writes %s into cwd and returns its absolute path", async (_description, outputPath, written) => {
		const probe = path.join(import.meta.dir, "fixtures", "html-export-path-probe.ts");
		const result = await $`${process.execPath} ${probe} ${mainFile} ${outputPath ?? []}`
			.cwd(root)
			// Skip the development viewer asset, which CI does not build.
			.env({ ...process.env, PI_BUNDLED: "1" })
			.quiet()
			.nothrow();
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(result.text()).toBe(path.join(root, written));
		expect((await readExportData(path.join(root, written))).header?.id).toBe("main");
	});
});
