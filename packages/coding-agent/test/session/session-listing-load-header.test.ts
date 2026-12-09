import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	getRecentSessions,
	listAllSessions,
	listAllSessionsForPicker,
	listIndexedSessions,
	listRecentSessions,
	listSessions,
	listSessionsForPicker,
	type SessionInfo,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lookupSessionTitle, recordSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const STREAMED_BYTES = 8 * 1024 * 1024;
const timestamp = "2024-01-01T00:00:00.000Z";

interface HeaderFixture {
	id: string;
	otherId: string;
	cwd: string;
}

function header(fixture: HeaderFixture, extra: Record<string, unknown> = {}, pretty = false): string {
	return `${JSON.stringify(
		{ type: "session", version: 4, id: fixture.id, timestamp, cwd: fixture.cwd, title: "header title", ...extra },
		null,
		pretty ? 1 : undefined,
	)}\n`;
}

function slot(title = "slot title"): string {
	return serializeTitleSlot({ title, source: "user", updatedAt: timestamp });
}

const prompt = `${JSON.stringify({
	type: "message",
	id: "u1",
	parentId: null,
	timestamp,
	message: { role: "user", content: "boundary prompt", timestamp: 1 },
})}\n`;
const compaction = `${JSON.stringify({
	type: "compaction",
	id: "c1",
	parentId: "u1",
	timestamp,
	firstKeptEntryId: "u1",
	summary: "compacted",
	shortSummary: "not the adopted title",
	tokensBefore: 1,
})}\n`;

interface HeaderCase {
	name: string;
	body: (fixture: HeaderFixture) => string;
	/** BOM rows intentionally use the unchanged loader as their whole-versus-stream oracle. */
	valid?: boolean;
	title?: string;
}

const cases: HeaderCase[] = [
	{ name: "ordinary padded slot", body: fixture => slot() + header(fixture), valid: true, title: "slot title" },
	{
		name: "short padded slot",
		body: fixture =>
			`${JSON.stringify({ type: "title", v: 1, title: "short title", updatedAt: timestamp, pad: "" })}\n` +
			header(fixture),
		valid: true,
		title: "short title",
	},
	{ name: "empty slot", body: fixture => slot("") + header(fixture), valid: true },
	{ name: "blank slot", body: fixture => slot("   ") + header(fixture), valid: true, title: "   " },
	{
		name: "padless title record",
		body: fixture =>
			`${JSON.stringify({ type: "title", v: 1, title: "not a slot", updatedAt: timestamp })}\n` + header(fixture),
		valid: false,
	},
	{ name: "truncated header", body: fixture => header(fixture).slice(0, -20), valid: false },
	{
		name: "invalid header followed by a turn",
		body: fixture => header(fixture).replace('"cwd"', "cwd"),
		valid: false,
	},
	{ name: "leading BOM header", body: fixture => "\uFEFF" + header(fixture) },
	{ name: "double BOM header", body: fixture => "\uFEFF\uFEFF" + header(fixture) },
	{ name: "BOM before slot", body: fixture => "\uFEFF" + slot() + header(fixture) },
	{ name: "BOM following slot", body: fixture => slot() + "\uFEFF" + header(fixture) },
	{ name: "BOM before and following slot", body: fixture => "\uFEFF" + slot() + "\uFEFF" + header(fixture) },
	{
		name: "damaged first line recovery",
		body: fixture => "{damaged}\n" + header(fixture),
		valid: true,
		title: "header title",
	},
	{
		name: "damaged line before slot",
		body: fixture => "{damaged}\n" + slot() + header(fixture),
		valid: false,
	},
	{
		name: "non-header before a later header",
		body: fixture => slot() + prompt + header(fixture),
		valid: false,
	},
	{
		name: "minified header across prefix",
		body: fixture => slot() + header(fixture, { pad: "p".repeat(5000) }),
		valid: true,
		title: "slot title",
	},
	{
		name: "multiline header across prefix",
		body: fixture => slot() + header(fixture, { pad: "p".repeat(5000) }, true),
		valid: true,
		title: "slot title",
	},
	{
		name: "nested header-like record before late outer identity",
		body: fixture =>
			`{"nested":\n${header(fixture, { id: fixture.otherId, title: "nested title" }).trimEnd()},\n` +
			`"pad":"${"p".repeat(5000)}",\n"type":"session","version":4,"id":"${fixture.id}",` +
			`"cwd":${JSON.stringify(fixture.cwd)},"timestamp":"${timestamp}","title":"outer title"\n}\n`,
		valid: true,
		title: "outer title",
	},
	{
		name: "nested multiline header beyond 1 MiB",
		body: fixture =>
			slot() +
			`{"nested":\n${header(fixture, { id: fixture.otherId }).trimEnd()},\n` +
			`"pad":"${"p".repeat(1024 * 1024 + 100)}",\n"type":"session","version":4,"id":"${fixture.id}",` +
			`"cwd":${JSON.stringify(fixture.cwd)},"timestamp":"${timestamp}","title":"outer title"\n}\n`,
		valid: true,
		title: "slot title",
	},
];

for (const pretty of [false, true]) {
	for (const bytes of [5000, 1024 * 1024 + 100]) {
		cases.push({
			name: `${pretty ? "multiline" : "minified"} late title after ${bytes} padding bytes`,
			body: fixture =>
				`${JSON.stringify(
					{
						type: "session",
						version: 4,
						id: fixture.id,
						timestamp,
						cwd: fixture.cwd,
						pad: "p".repeat(bytes),
						title: "late title",
					},
					null,
					pretty ? 1 : undefined,
				)}\n`,
			valid: true,
			title: "late title",
		});
	}
}
for (const bytes of [4094, 4095, 4096, 4097, 4098]) {
	cases.push({
		name: `header ending at byte ${bytes}`,
		body: fixture => {
			const empty = slot() + header(fixture, { pad: "" });
			return slot() + header(fixture, { pad: "p".repeat(bytes - Buffer.byteLength(empty)) });
		},
		valid: true,
		title: "slot title",
	});
}

for (const kind of ["file", "memory"] as const) {
	describe(`${kind} listings adopt the loaded header`, () => {
		const dirs = useTempAgentDir(`omp-${kind}-listing-header-`);
		it("omits empty and title-only files whose load adopts no header", async () => {
			const storage = kind === "file" ? new FileSessionStorage() : new MemorySessionStorage();
			const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
			for (const [name, body] of [
				["empty", ""],
				["title-only", slot()],
			] as const) {
				const file = path.join(sessionDir, `${name}.jsonl`);
				await storage.writeText(file, body);
				expect((await loadSessionFile(file, storage)).entries).toEqual([]);
			}
			expect(await listSessions(sessionDir, storage)).toEqual([]);
			const picker = await listSessionsForPicker(sessionDir, storage, new Set());
			expect(picker.sessions).toEqual([]);
			expect(await picker.complete).toEqual([]);
			expect(await getRecentSessions(sessionDir, 4, storage)).toEqual([]);
		});
		for (const [name, slotTitle, expectedTitle] of [
			["never titled", undefined, "not the adopted title"],
			["cleared slot", "", undefined],
			["whitespace slot", " \t ", undefined],
		] as const) {
			it(`${name}: listings and welcome use a compaction recap only without an adopted title slot`, async () => {
				const storage = kind === "file" ? new FileSessionStorage() : new MemorySessionStorage();
				const fixture = { id: Bun.randomUUIDv7(), otherId: Bun.randomUUIDv7(), cwd: dirs.cwd };
				const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
				const file = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${fixture.id}.jsonl`);
				const titleSlot = slotTitle === undefined ? "" : slot(slotTitle);
				await storage.writeText(file, titleSlot + header(fixture, { title: undefined }) + prompt + compaction);
				await storage.drain();

				const expected = [{ path: file, id: fixture.id, title: expectedTitle }];
				const rows = await listSessions(sessionDir, storage);
				expect(rows.map(row => ({ path: row.path, id: row.id, title: row.title }))).toEqual(expected);
				const picker = await listSessionsForPicker(sessionDir, storage, new Set());
				for (const sessions of [picker.sessions, await picker.complete]) {
					expect(sessions.map(row => ({ path: row.path, id: row.id, title: row.title }))).toEqual(expected);
				}
				expect(
					(await getRecentSessions(sessionDir, 4, storage)).map(row => ({ path: row.path, name: row.name })),
				).toEqual([{ path: file, name: expectedTitle ?? "boundary prompt" }]);
			}, 60_000);
		}
		for (const large of [false, true]) {
			for (const testCase of cases) {
				it(`${large ? "large" : "small"} ${testCase.name}: list, picker and welcome agree with a real open`, async () => {
					const storage = kind === "file" ? new FileSessionStorage() : new MemorySessionStorage();
					const fixture = { id: Bun.randomUUIDv7(), otherId: Bun.randomUUIDv7(), cwd: dirs.cwd };
					const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
					const file = path.join(sessionDir, "boundary.jsonl");
					let body = testCase.body(fixture) + prompt + compaction;
					if (large) body += " ".repeat(STREAMED_BYTES + 2 - Buffer.byteLength(body));
					await storage.writeText(file, body);
					const loaded = await loadSessionFile(file, storage);
					const adopted = loaded.entries[0];
					const valid = adopted?.type === "session";
					if (testCase.valid !== undefined) {
						expect(valid).toBe(testCase.valid);
						if (valid) expect(adopted.title).toBe(testCase.title);
					}
					const title = valid && adopted.title?.trim() ? adopted.title : undefined;
					const wanted = valid ? [{ id: fixture.id, title }] : [];
					const view = (rows: SessionInfo[]) => rows.map(row => ({ id: row.id, title: row.title }));
					const picker = await listSessionsForPicker(sessionDir, storage, new Set());
					expect(view(picker.sessions)).toEqual(wanted);
					expect(view(await picker.complete)).toEqual(wanted);
					expect(view(await listSessions(sessionDir, storage))).toEqual(wanted);
					expect(view(await SessionManager.list(dirs.cwd, sessionDir, storage))).toEqual(wanted);
					const managerPicker = await SessionManager.listForPicker(dirs.cwd, sessionDir, storage);
					expect(view(managerPicker.sessions)).toEqual(wanted);
					expect(view(await managerPicker.complete)).toEqual(wanted);
					if (kind === "file") {
						expect(view(await listAllSessions(storage))).toEqual(wanted);
						expect(view(await SessionManager.listAll(storage))).toEqual(wanted);
						expect(view(await listRecentSessions({ sessionDir, limit: 4 }))).toEqual(wanted);
						const allPicker = await listAllSessionsForPicker(storage, new Set());
						expect(view(allPicker.sessions)).toEqual(wanted);
						expect(view(await allPicker.complete)).toEqual(wanted);
					}
					expect(
						(await getRecentSessions(sessionDir, 4, storage)).map(row => ({ path: row.path, name: row.name })),
					).toEqual(valid ? [{ path: file, name: title?.trim() || "boundary prompt" }] : []);
					if (valid) {
						const opened = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
						try {
							expect(opened.getSessionId()).toBe(fixture.id);
							expect(opened.getSessionName()).toBe(adopted.title);
						} finally {
							await opened.close();
						}
					} else {
						await expect(
							SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true }),
						).rejects.toThrow("the session header is missing or malformed");
					}
				});
			}
		}
	});
}

describe("indexed picker candidates validate current content", () => {
	const dirs = useTempAgentDir("omp-indexed-header-");
	for (const variant of [
		"rejected",
		"truncated",
		"retitled",
		"cleared",
		"replaced identity",
		"pinned empty",
	] as const) {
		it(`${variant}: initial and completed rows never trust the filename or stale title`, async () => {
			const storage = new FileSessionStorage();
			const fixture = { id: Bun.randomUUIDv7(), otherId: Bun.randomUUIDv7(), cwd: dirs.cwd };
			const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
			const file = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${fixture.otherId}.jsonl`);
			const rejected = variant === "rejected" || variant === "truncated";
			const currentTitle = variant === "retitled" || variant === "replaced identity" ? "current title" : "";
			let body = slot(currentTitle) + (variant === "rejected" ? "\uFEFF" : "") + header(fixture);
			if (variant !== "pinned empty") body += prompt;
			if (variant === "truncated") body = "";
			await storage.writeText(file, body);
			const loaded = await loadSessionFile(file, storage);
			expect(loaded.entries[0]?.type === "session").toBe(!rejected);
			recordSessionTitle(fixture.otherId, "stale title");
			const pinned = variant === "pinned empty" ? new Set([fixture.id]) : new Set<string>();
			const wanted = rejected ? [] : [{ id: fixture.id, title: currentTitle || undefined }];
			const view = (rows: SessionInfo[]) => rows.map(row => ({ id: row.id, title: row.title }));
			for (const picker of [
				await listSessionsForPicker(sessionDir, storage, pinned),
				await listAllSessionsForPicker(storage, pinned),
			]) {
				expect(view(picker.sessions)).toEqual(wanted);
				expect(view(await picker.complete)).toEqual(wanted);
			}
			expect(view(await listIndexedSessions(sessionDir))).toEqual(variant === "pinned empty" ? [] : wanted);
			expect((await getRecentSessions(sessionDir, 4, storage)).map(row => row.name)).toEqual(
				rejected || variant === "pinned empty" ? [] : [currentTitle || "boundary prompt"],
			);
			if (!rejected) {
				const opened = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
				try {
					expect(opened.getSessionId()).toBe(fixture.id);
					expect(opened.getSessionName()).toBe(currentTitle || undefined);
				} finally {
					await opened.close();
				}
				expect(lookupSessionTitle(fixture.id)).toBe(currentTitle);
			}
		});
	}

	it("filters a late outer origin by the header the real open adopts", async () => {
		const storage = new FileSessionStorage();
		const fixture = { id: Bun.randomUUIDv7(), otherId: Bun.randomUUIDv7(), cwd: dirs.cwd };
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const file = path.join(sessionDir, "late-origin.jsonl");
		const body =
			`${JSON.stringify({
				type: "session",
				version: 4,
				id: fixture.id,
				timestamp,
				cwd: dirs.cwd,
				pad: "p".repeat(5000),
				origin: "chrome",
				title: "panel title",
			})}\n` + prompt;
		await storage.writeText(file, body);
		const opened = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
		try {
			expect(opened.getHeader()?.origin).toBe("chrome");
			expect((await listRecentSessions({ sessionDir, limit: 4, origin: "chrome" })).map(row => row.id)).toEqual([
				opened.getSessionId(),
			]);
			expect(await listSessions(sessionDir, storage)).toEqual([]);
		} finally {
			await opened.close();
		}
	});
});
