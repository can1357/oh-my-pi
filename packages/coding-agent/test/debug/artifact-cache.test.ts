import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearArtifactCache, getArtifactCacheStats } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

afterEach(cleanupTempDirs);

const DAY_MS = 86_400_000;

async function age(target: string, days: number): Promise<void> {
	const when = new Date(Date.now() - days * DAY_MS);
	await fs.utimes(target, when, when);
}

/** `<root>/<project>/<session>.jsonl` plus one 5-byte spill in `local/`, all backdated by `days`. */
async function session(root: string, project: string, name: string, days: number): Promise<string> {
	const artifacts = path.join(root, project, name);
	const local = path.join(artifacts, "local");
	const spill = path.join(local, "1.log");
	await Bun.write(`${artifacts}.jsonl`, "{}\n");
	await Bun.write(spill, "hello");
	await age(spill, days);
	await age(local, days);
	await age(`${artifacts}.jsonl`, days);
	await age(artifacts, days);
	return artifacts;
}

const exists = (target: string) =>
	fs.stat(target).then(
		() => true,
		() => false,
	);

describe("artifact cache", () => {
	it("removes a stale session's spills and the folders they leave empty, but keeps transcripts and project folders", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const stale = await session(root, "-old-project", "stale", 60);
		const fresh = await session(root, "-old-project", "fresh", 1);
		await age(path.join(root, "-old-project"), 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(stale)).toBe(false);
		expect(await exists(`${stale}.jsonl`)).toBe(true);
		expect(await exists(fresh)).toBe(true);
		expect(await exists(`${fresh}.jsonl`)).toBe(true);
	});

	it("keeps artifacts of a session whose transcript was written recently", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const resumed = await session(root, "-project", "resumed", 60);
		await age(`${resumed}.jsonl`, 0);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 0 });
		expect(await exists(path.join(resumed, "local", "1.log"))).toBe(true);
	});

	it("reports spills, not transcripts, in the stats", async () => {
		const root = await tempDir("omp-artifact-cache-");
		await session(root, "-a", "one", 40);
		await session(root, "-b", "two", 2);
		await Bun.write(path.join(root, "-b", "no-artifacts.jsonl"), "{}\n".repeat(100));

		const stats = await getArtifactCacheStats(root);
		expect(stats.count).toBe(2);
		expect(stats.totalSize).toBe(10);
		expect(Date.now() - (stats.oldestDate?.getTime() ?? 0)).toBeGreaterThan(39 * DAY_MS);
	});

	/**
	 * Clearing a stale session removes current and legacy tool-output spills, a staging file,
	 * and a clone's spill. It prunes the emptied clone directories and keeps transcripts,
	 * non-spill files, spill names outside spill roots, and symlinks.
	 */
	it("removes only current and legacy tool-output spills from a stale session", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const project = path.join(root, "-project");
		const stale = path.join(project, "stale");
		const transcriptName = "stale.jsonl";
		const transcript = path.join(project, transcriptName);
		const transcriptContent = '{"id":"stale"}\n';
		const local = path.join(stale, "local");
		const clone = path.join(stale, "Clone");
		const cloneLocal = path.join(clone, "local");
		const symlink = path.join(local, "4.log");
		const spills = Object.entries({
			"local/1.log": "Current tool output",
			"2.bash.log": "Legacy tool output",
			"local/1.log.tmp-0b9e5f3c-6a7d-4e2b-9c1f-2d3e4f5a6b7c": "Staged tool output",
			"Clone/local/3.log": "Cloned session tool output",
		});
		const keptFiles = Object.entries({
			"Explore.jsonl": '{"id":"Explore"}\n',
			"Explore/Explore.Helper.jsonl": '{"id":"Explore.Helper"}\n',
			"Explore/Explore.Helper.md": "Nested subagent output\n",
			"draft.txt": "Unsent prompt",
			"btw-history/entry-1.json": '{"question":"Side question"}',
			"local/PLAN.md": "Session plan\n",
			"local/paste-1.md": "Pasted text\n",
			"handoff-2026-10-01T10-00-00-000Z.md": "Saved handoff\n",
			"local/notes.log": "Session notes\n",
			"Clone.jsonl": '{"id":"Clone"}\n',
			"notes/local/3.log": "Notes outside a spill root\n",
		});
		const files = [...keptFiles, ...spills];
		await Bun.write(transcript, transcriptContent);
		for (const [name, content] of files) {
			await Bun.write(path.join(stale, name), content);
		}
		await fs.symlink("../draft.txt", symlink);

		for (const [name] of files) {
			await age(path.join(stale, name), 60);
		}
		await age(cloneLocal, 60);
		await age(path.join(stale, "notes/local"), 60);
		await age(path.join(stale, "btw-history"), 60);
		await age(path.join(stale, "Explore"), 60);
		await age(clone, 60);
		await age(local, 60);
		await age(path.join(stale, "notes"), 60);
		await age(project, 60);
		await age(root, 60);
		await age(transcript, 60);
		await age(stale, 60);

		const result = await clearArtifactCache(root, 30);

		for (const [name, content] of keptFiles) {
			const file = path.join(stale, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
		expect(await exists(transcript), transcriptName).toBe(true);
		expect(await Bun.file(transcript).text(), transcriptName).toBe(transcriptContent);
		expect((await fs.lstat(symlink)).isSymbolicLink()).toBe(true);
		for (const [name] of spills) {
			expect(await exists(path.join(stale, name)), name).toBe(false);
		}
		expect(await exists(cloneLocal)).toBe(false);
		expect(await exists(clone)).toBe(false);
		expect(await exists(local)).toBe(true);
		expect(await exists(stale)).toBe(true);
		expect(result).toEqual({ removed: 4 });
	});

	/**
	 * On Windows a session whose `<session>/local` reaches 180 characters spills into
	 * `omp-local/<session id>` under the temporary directory, with or without a session folder.
	 */
	it("removes spills from a long session's temporary local root and keeps its other files", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const project = path.join(root, "-project");
		const sessions = ["long-a", "long-b"].map(id => ({
			dir: path.join(project, `${id}-${"x".repeat(140)}`),
			local: path.join(tmpDir, "omp-local", id),
			header: `${JSON.stringify({ type: "session", id })}\n`,
		}));
		const draft = path.join(sessions[0].dir, "draft.txt");
		await Bun.write(draft, "Unsent prompt");
		await age(sessions[0].dir, 60);
		for (const { dir, local, header } of sessions) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
			await Bun.write(`${dir}.jsonl`, header);
			await Bun.write(path.join(local, "1.log"), "Spilled tool output");
			await Bun.write(path.join(local, "PLAN.md"), "Session plan\n");
			for (const target of [`${dir}.jsonl`, path.join(local, "1.log"), path.join(local, "PLAN.md"), local]) {
				await age(target, 60);
			}
		}
		expect(await exists(sessions[1].dir)).toBe(false);

		expect(await clearArtifactCache(root, 30, { platform: "win32", tmpDir })).toEqual({ removed: 2 });
		for (const { dir, local, header } of sessions) {
			expect(await exists(path.join(local, "1.log"))).toBe(false);
			expect(await Bun.file(path.join(local, "PLAN.md")).text()).toBe("Session plan\n");
			expect(await exists(local)).toBe(true);
			expect(await Bun.file(`${dir}.jsonl`).text()).toBe(header);
		}
		expect(await Bun.file(draft).text()).toBe("Unsent prompt");
	});

	it("counts only spills and agrees with the clear", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const project = path.join(root, "-project");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const fixtures: { name: string; days: number; spills: Record<string, string>; id?: string }[] = [
			{ name: "stale", days: 60, spills: { "local/1.log": "a", "local/2.log": "bb", "3.bash.log": "ccc" } },
			{ name: "fresh", days: 1, spills: { "local/1.log": "dddd" } },
			{ name: "older", days: 90, spills: {} },
			{ name: `long-${"x".repeat(140)}`, days: 70, spills: {}, id: "long" },
		];
		const keptFiles = {
			"draft.txt": "Unsent prompt",
			"local/notes.log": "Session notes\n",
		};
		const externalSpill = path.join(tmpDir, "omp-local", "long", "1.log");
		for (const { name, days, spills, id } of fixtures) {
			const dir = path.join(project, name);
			const transcript = `${dir}.jsonl`;
			const when = new Date(now - days * DAY_MS);
			await Bun.write(transcript, id ? `${JSON.stringify({ type: "session", id })}\n` : "{}\n");
			if (id) {
				expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
				await Bun.write(externalSpill, "hello");
				await fs.utimes(externalSpill, when, when);
			}
			for (const [file, content] of Object.entries({ ...keptFiles, ...spills })) {
				const target = path.join(dir, file);
				await Bun.write(target, content);
				await fs.utimes(target, when, when);
			}
			await fs.utimes(path.join(dir, "local"), when, when);
			await fs.utimes(transcript, when, when);
			await fs.utimes(dir, when, when);
		}

		const options = { platform: "win32", tmpDir } as const;
		expect(await getArtifactCacheStats(root, options)).toEqual({
			count: 5,
			totalSize: 15,
			oldestDate: new Date(now - 70 * DAY_MS),
		});
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 4 });
		expect(await exists(path.dirname(externalSpill))).toBe(false);
		expect(await exists(path.join(tmpDir, "omp-local"))).toBe(true);
		for (const { name, id } of fixtures) {
			const transcript = `${path.join(project, name)}.jsonl`;
			expect(await Bun.file(transcript).text()).toBe(id ? `${JSON.stringify({ type: "session", id })}\n` : "{}\n");
			for (const [file, content] of Object.entries(keptFiles)) {
				expect(await Bun.file(path.join(project, name, file)).text(), `${name}/${file}`).toBe(content);
			}
		}
	});

	/** Clearing a stale session removes spill backups without touching files in symlinked folders. */
	it("removes a spill's replacement backup and does not follow a symlinked folder", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const outside = await tempDir("omp-artifact-cache-outside-");
		const project = path.join(root, "-project");
		const stale = path.join(project, "stale");
		const transcript = `${stale}.jsonl`;
		const local = path.join(stale, "local");
		const backup = path.join(local, "1.log.4242.0b9e5f3c-6a7d-4e2b-9c1f-2d3e4f5a6b7c.bak");
		const draft = path.join(stale, "draft.txt");
		const linked = path.join(stale, "Linked");
		const linkedTranscript = `${linked}.jsonl`;
		const outsideLocal = path.join(outside, "local");
		const outsideSpill = path.join(outsideLocal, "5.log");
		const outsideContent = "Tool output outside the sessions root";

		await Bun.write(transcript, '{"id":"stale"}\n');
		await Bun.write(backup, "Spill replacement backup");
		await Bun.write(draft, "Unsent prompt");
		await Bun.write(linkedTranscript, '{"id":"Linked"}\n');
		await Bun.write(outsideSpill, outsideContent);
		await fs.symlink(outside, linked, "dir");

		for (const target of [backup, draft, linkedTranscript, local, transcript, stale, project, root]) {
			await age(target, 60);
		}
		for (const target of [outsideSpill, outsideLocal, outside]) {
			await age(target, 60);
		}

		const result = await clearArtifactCache(root, 30);

		expect(await exists(backup), path.basename(backup)).toBe(false);
		expect(result).toEqual({ removed: 1 });
		expect(await Bun.file(outsideSpill).text()).toBe(outsideContent);
		expect((await fs.lstat(linked)).isSymbolicLink()).toBe(true);
		expect(await exists(draft)).toBe(true);
		expect(await exists(linkedTranscript)).toBe(true);
	});

	/** Clearing a stale session keeps user files outside spill roots even when they resemble a nested session. */
	it("does not take a folder beside a .jsonl file outside a spill root for a spill root", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const project = path.join(root, "-project");
		const stale = path.join(project, "stale");
		const transcript = `${stale}.jsonl`;
		const spill = path.join(stale, "local/1.log");
		const keptFiles = Object.entries({
			"local/report.jsonl": '{"report":"local"}\n',
			"local/report/local/1.log": "Local report log",
			"notes/report.jsonl": '{"report":"notes"}\n',
			"notes/report/2.bash.log": "Notes report log",
		});

		await Bun.write(transcript, '{"id":"stale"}\n');
		await Bun.write(spill, "Tool output");
		for (const [name, content] of keptFiles) {
			await Bun.write(path.join(stale, name), content);
		}

		await age(spill, 60);
		for (const [name] of keptFiles) {
			await age(path.join(stale, name), 60);
		}
		for (const directory of ["local/report/local", "local/report", "notes/report", "local", "notes"]) {
			await age(path.join(stale, directory), 60);
		}
		await age(project, 60);
		await age(root, 60);
		await age(transcript, 60);
		await age(stale, 60);

		const result = await clearArtifactCache(root, 30);

		for (const [name, content] of keptFiles) {
			const file = path.join(stale, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
		expect(await exists(spill)).toBe(false);
		expect(result).toEqual({ removed: 1 });
	});

	/**
	 * A folder is the root's `local/` only by its exact name. A clone folder named `Local` beside
	 * `Local.jsonl` is no spill root either, because no folder named `local`, in any case, is one.
	 */
	it("matches local/ by its exact name and keeps a clone folder named Local", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const project = path.join(root, "-project");
		const stale = path.join(project, "stale");
		const transcript = `${stale}.jsonl`;
		const spills = ["local/1.log"];
		const keptFiles = Object.entries({
			"local/2.bash.log": "Agent-written log",
			"Local.jsonl": '{"id":"Local"}\n',
			"Local/local/3.log": "Tool output",
		});

		await Bun.write(transcript, '{"id":"stale"}\n');
		for (const name of spills) {
			await Bun.write(path.join(stale, name), "Tool output");
		}
		for (const [name, content] of keptFiles) {
			await Bun.write(path.join(stale, name), content);
		}

		for (const name of spills) {
			await age(path.join(stale, name), 60);
		}
		for (const [name] of keptFiles) {
			await age(path.join(stale, name), 60);
		}
		for (const directory of ["Local/local", "Local", "local"]) {
			await age(path.join(stale, directory), 60);
		}
		await age(project, 60);
		await age(root, 60);
		await age(transcript, 60);
		await age(stale, 60);

		const result = await clearArtifactCache(root, 30);

		for (const [name, content] of keptFiles) {
			const file = path.join(stale, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
		for (const name of spills) {
			expect(await exists(path.join(stale, name)), name).toBe(false);
		}
		expect(result).toEqual({ removed: 1 });
	});

	/** Count an in-tree spill once and prune its empty local directory without removing notes. */
	it("treats a spill root named ..child as inside the session folder", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const project = path.join(root, "-project");
		const stale = path.join(project, "stale");
		const transcript = `${stale}.jsonl`;
		const child = path.join(stale, "..child");
		const childTranscript = `${child}.jsonl`;
		const local = path.join(child, "local");
		const spill = path.join(local, "1.log");
		const notes = path.join(child, "notes.txt");

		await Bun.write(transcript, "{}\n");
		await Bun.write(childTranscript, '{"type":"session","id":"dotdot-child"}\n');
		await Bun.write(spill, "hello");
		await Bun.write(notes, "Session notes");
		for (const target of [spill, notes, childTranscript, local, child, project, root, transcript, stale]) {
			await age(target, 60);
		}

		expect(await getArtifactCacheStats(root)).toMatchObject({ count: 1, totalSize: 5 });
		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(local)).toBe(false);
		expect(await exists(child)).toBe(true);
		expect(await Bun.file(notes).text()).toBe("Session notes");
	});

	/** A symlink at omp-local keeps its target out of both stats and clearing. */
	it("does not follow a link at omp-local to a temporary root", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const outside = await tempDir("omp-artifact-cache-outside-");
		const project = path.join(root, "-project");
		const stale = path.join(project, `long-c-${"x".repeat(140)}`);
		const transcript = `${stale}.jsonl`;
		const draft = path.join(stale, "draft.txt");
		const linked = path.join(tmpDir, "omp-local");
		const outsideLocal = path.join(outside, "long-c");
		const outsideSpill = path.join(outsideLocal, "1.log");

		expect(path.resolve(stale, "local").length).toBeGreaterThanOrEqual(180);
		await Bun.write(transcript, '{"type":"session","id":"long-c"}\n');
		await Bun.write(draft, "Unsent prompt");
		await Bun.write(outsideSpill, "Spilled tool output");
		await fs.symlink(outside, linked, "dir");
		for (const target of [draft, outsideSpill, outsideLocal, outside, project, root, transcript, stale]) {
			await age(target, 60);
		}

		const options = { platform: "win32", tmpDir } as const;
		expect((await getArtifactCacheStats(root, options)).count).toBe(0);
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 0 });
		expect(await Bun.file(outsideSpill).text()).toBe("Spilled tool output");
		expect((await fs.lstat(linked)).isSymbolicLink()).toBe(true);
	});

	/** A recent subagent transcript keeps the whole session fresh for clearing and stats. */
	it("keeps a session whose resumed subagent wrote its transcript recently", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const stale = path.join(root, "-project", "stale");
		const transcript = `${stale}.jsonl`;
		const spill = path.join(stale, "local", "1.log");

		await Bun.write(transcript, "{}\n");
		await Bun.write(spill, "hello");
		await Bun.write(path.join(stale, "Explore.jsonl"), '{"id":"Explore"}\n');
		await age(transcript, 60);
		await age(stale, 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 0 });
		expect(await exists(spill)).toBe(true);
		const stats = await getArtifactCacheStats(root);
		expect(stats.count).toBe(1);
		expect(stats.oldestDate?.getTime() ?? 0).toBeGreaterThan(Date.now() - DAY_MS);
	});

	/** Clearing a stale session leaves files in the folder beside an advisor transcript untouched. */
	it("does not take an advisor transcript's folder for a spill root", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const stale = path.join(root, "-project", "stale");
		const transcript = `${stale}.jsonl`;
		const advisorTranscript = path.join(stale, "__advisor.jsonl");
		const advisorDir = path.join(stale, "__advisor");
		const advisorLocal = path.join(advisorDir, "local");
		const advisorOutput = path.join(advisorLocal, "1.log");
		const advisorContent = "Advisor notes";
		const local = path.join(stale, "local");
		const spill = path.join(local, "2.log");

		await Bun.write(transcript, "{}\n");
		await Bun.write(advisorTranscript, "{}\n");
		await Bun.write(advisorOutput, advisorContent);
		await Bun.write(spill, "Tool output");
		for (const target of [
			advisorTranscript,
			advisorOutput,
			spill,
			advisorLocal,
			advisorDir,
			local,
			transcript,
			stale,
		]) {
			await age(target, 60);
		}

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(spill)).toBe(false);
		expect(await exists(advisorOutput)).toBe(true);
		expect(await Bun.file(advisorOutput).text()).toBe(advisorContent);
	});

	/** Clearing a stale session leaves files in the folder beside a `.bak` transcript untouched. */
	it("does not take a .bak transcript's folder for a spill root", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const stale = path.join(root, "-project", "stale");
		const transcript = `${stale}.jsonl`;
		const local = path.join(stale, "local");
		const spill = path.join(local, "2.log");
		const subagentTranscript = path.join(stale, "Explore.jsonl");
		const subagentDir = path.join(stale, "Explore");
		const subagentLocal = path.join(subagentDir, "local");
		const subagentSpill = path.join(subagentLocal, "3.log");
		const backupTranscript = path.join(stale, "draft.bak.jsonl");
		const backupDir = path.join(stale, "draft.bak");
		const backupLocal = path.join(backupDir, "local");
		const backupOutput = path.join(backupLocal, "1.log");
		const backupContent = "backup draft";

		await Bun.write(transcript, "{}\n");
		await Bun.write(spill, "session");
		await Bun.write(subagentTranscript, "{}\n");
		await Bun.write(subagentSpill, "subagent");
		await Bun.write(backupTranscript, "{}\n");
		await Bun.write(backupOutput, backupContent);
		for (const target of [
			spill,
			subagentTranscript,
			subagentSpill,
			backupTranscript,
			backupOutput,
			local,
			subagentLocal,
			subagentDir,
			backupLocal,
			backupDir,
			transcript,
			stale,
		]) {
			await age(target, 60);
		}

		expect(await getArtifactCacheStats(root)).toMatchObject({ count: 2, totalSize: 15 });
		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 2 });
		expect(await exists(spill)).toBe(false);
		expect(await exists(subagentSpill)).toBe(false);
		expect(await Bun.file(backupOutput).text()).toBe(backupContent);
	});

	/**
	 * A folder named `local`, in any case, is never a clone's spill root. A clone or subagent with the id
	 * `local` writes `local.jsonl` beside the session's `local/`, and on a case-insensitive volume the
	 * session's `local/` keeps the stored name of a clone folder titled `Local` that was made first.
	 */
	it("never takes a folder named local for a clone's spill root", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const project = path.join(root, "-project");
		const sessions = {
			"clone-id": {
				spills: ["local/1.log"],
				kept: {
					"local.jsonl": '{"id":"local"}\n',
					"local/2.bash.log": "Agent-written log",
					"local/report.jsonl": '{"id":"report"}\n',
					"local/report/3.bash.log": "Agent-written log",
				},
			},
			"clone-title": {
				spills: [],
				kept: {
					"Local.jsonl": '{"id":"Local"}\n',
					"Local/1.log": "Tool output",
					"Local/2.bash.log": "Agent-written log",
				},
			},
		};

		for (const [name, { spills, kept }] of Object.entries(sessions)) {
			const session = path.join(project, name);
			await Bun.write(`${session}.jsonl`, `{"id":"${name}"}\n`);
			for (const file of spills) {
				await Bun.write(path.join(session, file), "Tool output");
			}
			for (const [file, content] of Object.entries(kept)) {
				await Bun.write(path.join(session, file), content);
			}
		}
		for (const entry of await fs.readdir(root, { recursive: true })) {
			await age(path.join(root, entry), 60);
		}
		await age(root, 60);

		const result = await clearArtifactCache(root, 30);

		for (const [name, { spills, kept }] of Object.entries(sessions)) {
			const session = path.join(project, name);
			for (const [file, content] of Object.entries(kept)) {
				const target = path.join(session, file);
				expect(await exists(target), `${name}/${file}`).toBe(true);
				expect(await Bun.file(target).text(), `${name}/${file}`).toBe(content);
			}
			for (const file of spills) {
				expect(await exists(path.join(session, file)), `${name}/${file}`).toBe(false);
			}
		}
		expect(result).toEqual({ removed: 1 });
	});

	/**
	 * On Windows, two copies of a transcript whose `<session>/local` paths reach 180 characters share one
	 * `omp-local/<session id>` root. A recent copy keeps that root's spills, and the stats count them once.
	 */
	it("keeps a temporary local root that a recent copy of the session shares", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const stale = path.join(root, "-project-a", `copy-${"x".repeat(140)}`);
		const recent = path.join(root, "-project-b", `copy-${"x".repeat(140)}`);
		const header = '{"type":"session","id":"shared-copy"}\n';
		const shared = path.join(tmpDir, "omp-local", "shared-copy");
		const sharedFiles = Object.entries({ "1.log": "a", "2.log": "bb", "PLAN.md": "Session plan\n" });
		const legacySpill = path.join(stale, "3.bash.log");

		for (const dir of [stale, recent]) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
			await Bun.write(`${dir}.jsonl`, header);
		}
		for (const [name, content] of sharedFiles) {
			await Bun.write(path.join(shared, name), content);
		}
		await Bun.write(legacySpill, "cccc");
		await fs.mkdir(recent);
		const ages: [string, number][] = [
			[path.join(shared, "1.log"), 60],
			[path.join(shared, "2.log"), 60],
			[path.join(shared, "PLAN.md"), 60],
			[legacySpill, 60],
			[`${stale}.jsonl`, 60],
			[`${recent}.jsonl`, 0],
			[shared, 60],
			[stale, 60],
			[recent, 60],
		];
		for (const [target, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(target, when, when);
		}

		const options = { platform: "win32", tmpDir } as const;
		expect(await getArtifactCacheStats(root, options)).toEqual({
			count: 3,
			totalSize: 7,
			oldestDate: new Date(now - 60 * DAY_MS),
		});
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 1 });
		expect(await exists(legacySpill)).toBe(false);
		for (const [name, content] of sharedFiles) {
			const file = path.join(shared, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
	});

	/**
	 * Both copies that share a temporary root are stale, and the newest use of either is a subagent
	 * transcript in the second copy's folder. The stats date the root's spills by that use and count
	 * them once, and the clear removes them once.
	 */
	it("clears a shared temporary local root only under the newest use of the sessions that share it", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const first = path.join(root, "-project-a", `copy-${"x".repeat(140)}`);
		const second = path.join(root, "-project-b", `copy-${"x".repeat(140)}`);
		const header = '{"type":"session","id":"shared-copy"}\n';
		const shared = path.join(tmpDir, "omp-local", "shared-copy");
		const spills = Object.entries({ "1.log": "a", "2.log": "bb" });
		const plan = path.join(shared, "PLAN.md");
		const subagentTranscript = path.join(second, "Explore.jsonl");

		for (const dir of [first, second]) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
			await Bun.write(`${dir}.jsonl`, header);
		}
		for (const [name, content] of spills) {
			await Bun.write(path.join(shared, name), content);
		}
		await Bun.write(plan, "Session plan\n");
		await Bun.write(subagentTranscript, '{"id":"Explore"}\n');
		await fs.mkdir(first);
		const ages: [string, number][] = [
			[path.join(shared, "1.log"), 60],
			[path.join(shared, "2.log"), 60],
			[plan, 60],
			[subagentTranscript, 40],
			[`${first}.jsonl`, 60],
			[`${second}.jsonl`, 60],
			[shared, 60],
			[first, 60],
			[second, 60],
		];
		for (const [target, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(target, when, when);
		}

		const options = { platform: "win32", tmpDir } as const;
		expect(await getArtifactCacheStats(root, options)).toEqual({
			count: 2,
			totalSize: 3,
			oldestDate: new Date(now - 40 * DAY_MS),
		});
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 2 });
		for (const [name] of spills) {
			expect(await exists(path.join(shared, name)), name).toBe(false);
		}
		expect(await Bun.file(plan).text()).toBe("Session plan\n");
		expect(await exists(shared)).toBe(true);
	});

	/**
	 * A copy of the transcript opened with `--session` outside the sessions folder shares the temporary root of
	 * the copy inside it, and the custom-session-files registry records it. While that copy is recent, the root's
	 * spills stay; once it is stale too, the clear removes them and leaves the outside copy's own files alone.
	 */
	it("keeps a shared temporary local root that a recent custom session file uses", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const outsideRoot = await tempDir("omp-artifact-cache-outside-");
		const customSessionFilesDir = await tempDir("omp-artifact-cache-registry-");
		const terminalSessionsDir = await tempDir("omp-artifact-cache-terminal-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const managed = path.join(root, "-project", `copy-${"x".repeat(140)}`);
		const outside = path.join(outsideRoot, `copy-${"x".repeat(140)}`);
		const header = '{"type":"session","id":"shared-copy"}\n';
		const shared = path.join(tmpDir, "omp-local", "shared-copy");
		const spills = Object.entries({ "1.log": "a", "2.log": "bb" });
		const legacySpill = path.join(outside, "4.bash.log");

		for (const dir of [managed, outside]) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
			await Bun.write(`${dir}.jsonl`, header);
		}
		for (const [name, content] of spills) {
			await Bun.write(path.join(shared, name), content);
		}
		await Bun.write(legacySpill, "dddd");
		await Bun.write(path.join(customSessionFilesDir, "marker"), `${outside}.jsonl`);
		await fs.mkdir(managed);
		const ages: [string, number][] = [
			[path.join(shared, "1.log"), 60],
			[path.join(shared, "2.log"), 60],
			[legacySpill, 60],
			[`${managed}.jsonl`, 60],
			[managed, 60],
			[shared, 60],
			[outside, 60],
			[`${outside}.jsonl`, 0],
		];
		for (const [target, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(target, when, when);
		}

		const options = { platform: "win32", tmpDir, customSessionFilesDir, terminalSessionsDir } as const;
		expect(await getArtifactCacheStats(root, options)).toEqual({ count: 2, totalSize: 3, oldestDate: new Date(now) });
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 0 });
		for (const target of [`${outside}.jsonl`, outside]) {
			const when = new Date(now - 60 * DAY_MS);
			await fs.utimes(target, when, when);
		}
		expect(await getArtifactCacheStats(root, options)).toEqual({
			count: 2,
			totalSize: 3,
			oldestDate: new Date(now - 60 * DAY_MS),
		});
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 2 });
		for (const [name] of spills) {
			expect(await exists(path.join(shared, name)), name).toBe(false);
		}
		expect(await Bun.file(legacySpill).text()).toBe("dddd");
	});

	/**
	 * A terminal breadcrumb records the outside copy by its cwd and a path relative to it. A recent write to
	 * that copy keeps the temporary root it shares with the copy in the sessions folder.
	 */
	it("keeps a shared temporary local root that a terminal breadcrumb's recent session uses", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const outsideRoot = await tempDir("omp-artifact-cache-outside-");
		const customSessionFilesDir = await tempDir("omp-artifact-cache-registry-");
		const terminalSessionsDir = await tempDir("omp-artifact-cache-terminal-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const managed = path.join(root, "-project", `copy-${"x".repeat(140)}`);
		const outside = path.join(outsideRoot, `copy-${"x".repeat(140)}`);
		const header = '{"type":"session","id":"shared-copy"}\n';
		const shared = path.join(tmpDir, "omp-local", "shared-copy");
		const spills = Object.entries({ "1.log": "a", "2.log": "bb" });
		const legacySpill = path.join(outside, "4.bash.log");

		for (const dir of [managed, outside]) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
			await Bun.write(`${dir}.jsonl`, header);
		}
		for (const [name, content] of spills) {
			await Bun.write(path.join(shared, name), content);
		}
		await Bun.write(legacySpill, "dddd");
		await Bun.write(path.join(terminalSessionsDir, "tty-1"), `${outsideRoot}\n${path.basename(outside)}.jsonl\n`);
		await fs.mkdir(managed);
		const ages: [string, number][] = [
			[path.join(shared, "1.log"), 60],
			[path.join(shared, "2.log"), 60],
			[legacySpill, 60],
			[`${managed}.jsonl`, 60],
			[managed, 60],
			[shared, 60],
			[outside, 60],
			[`${outside}.jsonl`, 0],
		];
		for (const [target, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(target, when, when);
		}

		const options = { platform: "win32", tmpDir, customSessionFilesDir, terminalSessionsDir } as const;
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 0 });
		for (const [name, content] of spills) {
			const file = path.join(shared, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
	});

	/**
	 * The custom-session-files registry is a file, so no outside copy can be ruled out. The stats still count every
	 * spill, and the clear keeps the temporary root's spills but removes the stale spill in the session's own folder.
	 */
	it("keeps every shared temporary local root when it cannot read a session folder", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const customSessionFilesDir = path.join(await tempDir("omp-artifact-cache-registry-"), "custom-session-files");
		const terminalSessionsDir = await tempDir("omp-artifact-cache-terminal-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const stale = path.join(root, "-project", `copy-${"x".repeat(140)}`);
		const shared = path.join(tmpDir, "omp-local", "lone-copy");
		const ownSpill = path.join(stale, "3.bash.log");
		const sharedSpill = path.join(shared, "1.log");

		expect(path.resolve(stale, "local").length).toBeGreaterThanOrEqual(180);
		await Bun.write(`${stale}.jsonl`, '{"type":"session","id":"lone-copy"}\n');
		await Bun.write(ownSpill, "ccc");
		await Bun.write(sharedSpill, "a");
		await Bun.write(customSessionFilesDir, "not a folder");
		const ages: [string, number][] = [
			[ownSpill, 60],
			[sharedSpill, 60],
			[`${stale}.jsonl`, 60],
			[stale, 60],
			[shared, 60],
		];
		for (const [target, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(target, when, when);
		}

		const options = { platform: "win32", tmpDir, customSessionFilesDir, terminalSessionsDir } as const;
		expect(await getArtifactCacheStats(root, options)).toEqual({
			count: 2,
			totalSize: 4,
			oldestDate: new Date(now - 60 * DAY_MS),
		});
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 1 });
		expect(await exists(ownSpill)).toBe(false);
		expect(await exists(sharedSpill)).toBe(true);
		expect(await Bun.file(sharedSpill).text()).toBe("a");
	});

	/**
	 * A copy whose transcript header cannot be read can share any temporary root, so no temporary root can be
	 * dated. The stats count every spill, and the clear keeps the shared root's spills but removes the stale
	 * spill in the other copy's own folder.
	 */
	it("keeps every shared temporary local root when it cannot read a transcript's header", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const customSessionFilesDir = await tempDir("omp-artifact-cache-registry-");
		const terminalSessionsDir = await tempDir("omp-artifact-cache-terminal-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const stale = path.join(root, "-project-a", `copy-${"x".repeat(140)}`);
		const broken = path.join(root, "-project-b", `copy-${"x".repeat(140)}`);
		const header = '{"type":"session","id":"shared-copy"}\n';
		const shared = path.join(tmpDir, "omp-local", "shared-copy");
		const spills = Object.entries({ "1.log": "a", "2.log": "bb" });
		const ownSpill = path.join(stale, "3.bash.log");

		for (const dir of [stale, broken]) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
		}
		await Bun.write(`${stale}.jsonl`, header);
		await fs.mkdir(stale);
		await Bun.write(ownSpill, "cccc");
		for (const [name, content] of spills) {
			await Bun.write(path.join(shared, name), content);
		}
		await fs.mkdir(broken, { recursive: true });
		// A transcript that links to itself fails every read with ELOOP, for root too.
		await fs.symlink(`${broken}.jsonl`, `${broken}.jsonl`);
		const ages: [string, number][] = [
			[path.join(shared, "1.log"), 60],
			[path.join(shared, "2.log"), 60],
			[ownSpill, 60],
			[`${stale}.jsonl`, 60],
			[shared, 60],
			[stale, 60],
			[broken, 0],
		];
		for (const [target, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(target, when, when);
		}

		const options = { platform: "win32", tmpDir, customSessionFilesDir, terminalSessionsDir } as const;
		expect((await getArtifactCacheStats(root, options)).count).toBe(3);
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 1 });
		expect(await exists(ownSpill)).toBe(false);
		for (const [name, content] of spills) {
			const file = path.join(shared, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
	});

	/**
	 * A transcript-only copy in the sessions folder can be a symlink to a transcript elsewhere, and the
	 * custom-session-files registry records it. A recent write to its target keeps the temporary root that it
	 * shares with a stale copy, and the stats date that root's spills by that write.
	 */
	it("keeps a shared temporary local root that a registered symlinked transcript uses", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const tmpDir = await tempDir("omp-artifact-cache-tmp-");
		const target = await tempDir("omp-artifact-cache-target-");
		const customSessionFilesDir = await tempDir("omp-artifact-cache-registry-");
		const terminalSessionsDir = await tempDir("omp-artifact-cache-terminal-");
		const now = Math.floor(Date.now() / 1000) * 1000;
		const stale = path.join(root, "-project-a", `copy-${"x".repeat(140)}`);
		const linked = path.join(root, "-project-b", `copy-${"x".repeat(140)}`);
		const real = path.join(target, "transcript.jsonl");
		const header = '{"type":"session","id":"shared-copy"}\n';
		const shared = path.join(tmpDir, "omp-local", "shared-copy");
		const spills = Object.entries({ "1.log": "a", "2.log": "bb" });

		for (const dir of [stale, linked]) {
			expect(path.resolve(dir, "local").length).toBeGreaterThanOrEqual(180);
		}
		await Bun.write(`${stale}.jsonl`, header);
		await fs.mkdir(stale);
		await Bun.write(real, header);
		for (const [name, content] of spills) {
			await Bun.write(path.join(shared, name), content);
		}
		await fs.mkdir(path.dirname(linked), { recursive: true });
		await fs.symlink(real, `${linked}.jsonl`);
		await Bun.write(path.join(customSessionFilesDir, "marker"), `${linked}.jsonl`);
		const ages: [string, number][] = [
			[path.join(shared, "1.log"), 60],
			[path.join(shared, "2.log"), 60],
			[`${stale}.jsonl`, 60],
			[shared, 60],
			[stale, 60],
			[real, 0],
		];
		for (const [file, days] of ages) {
			const when = new Date(now - days * DAY_MS);
			await fs.utimes(file, when, when);
		}

		const options = { platform: "win32", tmpDir, customSessionFilesDir, terminalSessionsDir } as const;
		expect(await getArtifactCacheStats(root, options)).toEqual({ count: 2, totalSize: 3, oldestDate: new Date(now) });
		expect(await clearArtifactCache(root, 30, options)).toEqual({ removed: 0 });
		for (const [name, content] of spills) {
			const file = path.join(shared, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
	});
});
