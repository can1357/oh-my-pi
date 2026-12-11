/**
 * Regression for #2084: `createSessionManager` must reject with `SessionResolutionError`
 * (and a usage hint) when `--resume` / `--fork` name a missing session, so
 * `runRootCommand` prints a clean stderr message instead of `[Uncaught Exception]`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	createSessionManager,
	exitWithNotice,
	SessionResolutionError,
	writeStartupNotice,
} from "@oh-my-pi/pi-coding-agent/main";
import {
	collectPendingToolCalls,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import * as sessionListingModule from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile, loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { ForkSourceNotFoundError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const args = (overrides: Partial<Args>): Args => ({
	messages: [],
	fileArgs: [],
	unknownFlags: new Map(),
	unrecognizedFlags: [],
	invalidFlagValues: [],
	...overrides,
});

const stubSettings = { get: () => undefined } as unknown as Settings;
const ID = "019ea530-0000-7000-0000-000000000000";

function sessionInfo(id: string, sessionPath: string, cwd: string): sessionListingModule.SessionInfo {
	return {
		id,
		path: sessionPath,
		cwd,
		title: "parent",
		created: new Date(0),
		modified: new Date(0),
		messageCount: 0,
		size: 0,
		firstMessage: "",
		allMessagesText: "",
	};
}

const resolvesTo = (session: sessionListingModule.SessionInfo | undefined) =>
	vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue(session && { session, scope: "local" });

it.each([
	{ mode: undefined, outputSchema: undefined, stream: "stdout" },
	// JSON mode keeps stdout clean.
	{ mode: "json" as const, outputSchema: undefined, stream: "stderr" },
	// A schema run's stdout is the result alone.
	{ mode: undefined, outputSchema: "{}", stream: "stderr" },
])("writeStartupNotice writes to $stream for mode=$mode schema=$outputSchema", ({ mode, outputSchema, stream }) => {
	const written = { stdout: "", stderr: "" };
	for (const name of ["stdout", "stderr"] as const) {
		vi.spyOn(process[name], "write").mockImplementation(chunk => {
			written[name] += String(chunk);
			return true;
		});
	}
	try {
		writeStartupNotice({ mode, outputSchema }, "hello\n");
	} finally {
		vi.restoreAllMocks();
	}
	expect(written).toEqual({ stdout: "", stderr: "", [stream]: "hello\n" });
});

it.each([
	{ outputSchema: undefined, code: 0 },
	// A schema launch that stops before running printed no result.
	{ outputSchema: "{}", code: 4 },
])("exitWithNotice exits $code when the output schema is $outputSchema", ({ outputSchema, code }) => {
	vi.spyOn(process.stdout, "write").mockReturnValue(true);
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const exit = vi.spyOn(process, "exit").mockImplementation(() => {
		throw new Error("exit");
	});
	try {
		expect(() => exitWithNotice({ mode: undefined, outputSchema }, "No sessions found")).toThrow("exit");
		expect(exit).toHaveBeenCalledWith(code);
	} finally {
		vi.restoreAllMocks();
	}
});

describe("createSessionManager — missing session (#2084)", () => {
	let cwd: string;
	let sessionDir: string;

	beforeEach(async () => {
		cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-resolution-"));
		sessionDir = path.join(cwd, "sessions");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(cwd, { recursive: true, force: true });
	});

	const sessionFiles = () => fsp.readdir(sessionDir).catch(() => []);

	/** A newer persisted session that an unknown id must not fall back to. */
	async function persistLatest() {
		const latest = SessionManager.create(cwd, sessionDir);
		latest.appendMessage({ role: "user", content: "latest should not be resumed", timestamp: Date.now() });
		await latest.rewriteEntries();
	}

	const missing = "019ea530-ffff-7000-8000-000000000000";
	it.each<{
		label: string;
		before?: () => unknown;
		arrange: () => Promise<{ argv: Partial<Args>; target: string }>;
	}>([
		{
			label: "--resume with an id the listing cannot resolve",
			before: () => resolvesTo(undefined),
			arrange: async () => ({ argv: { resume: ID }, target: ID }),
		},
		{
			label: "--fork with an id the listing cannot resolve",
			before: () => resolvesTo(undefined),
			arrange: async () => ({ argv: { fork: ID }, target: ID }),
		},
		{
			label: "--resume with an unknown id instead of the latest persisted session",
			before: () => persistLatest(),
			arrange: async () => ({ argv: { resume: missing, sessionDir }, target: missing }),
		},
		{
			label: "--continue followed by an unknown id instead of the latest",
			before: () => persistLatest(),
			arrange: async () => ({ argv: { continue: true, messages: [missing], sessionDir }, target: missing }),
		},
		{
			label: "--fork with a missing path (#11491)",
			arrange: async () => {
				const target = path.join(cwd, "ghost-zz9q.jsonl");
				return { argv: { fork: target, sessionDir }, target };
			},
		},
		{
			label: "--fork <id> whose resolved session vanished before forkFrom reads it (#11491)",
			arrange: async () => {
				resolvesTo(sessionInfo(ID, path.join(cwd, "vanished.jsonl"), cwd));
				return { argv: { fork: ID, sessionDir }, target: ID };
			},
		},
		{
			label: "--fork with an ENOTDIR path (#11491)",
			arrange: async () => {
				await Bun.write(path.join(cwd, "file.txt"), "not a directory");
				const target = path.join(cwd, "file.txt", "child.jsonl");
				return { argv: { fork: target, sessionDir }, target };
			},
		},
	])("rejects $label with a hinted SessionResolutionError, writing no session", async ({ before, arrange }) => {
		await before?.();
		const { argv, target } = await arrange();
		const filesBefore = await sessionFiles();
		const caught = await createSessionManager(args(argv), cwd, stubSettings).catch((err: unknown) => err);
		// The exported class, so `runRootCommand`'s `instanceof` check works.
		expect(caught).toBeInstanceOf(SessionResolutionError);
		expect(caught).toMatchObject({
			message: `Session "${target}" not found.`,
			hint: expect.stringContaining("omp --resume"),
		});
		expect(await sessionFiles()).toEqual(filesBefore);
	});

	it.each([
		{ argv: { fork: "019ea530" }, flag: "--fork" },
		// #12008: --resume / --continue with --no-session were silently discarded.
		{ argv: { resume: "019ea530" }, flag: "--resume" },
		{ argv: { resume: true }, flag: "--resume" },
		{ argv: { continue: true, messages: ["hello there"] }, flag: "--continue" },
	] as Array<{ argv: Partial<Args>; flag: string }>)(
		"rejects $flag ($argv) combined with --no-session",
		async ({ argv, flag }) => {
			await expect(
				createSessionManager(args({ ...argv, noSession: true }), "/current/project", stubSettings),
			).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `${flag} requires session persistence`,
				hint: undefined,
			});
		},
	);

	it("defers --resume + --no-session rejection while extension flag ownership is unresolved", async () => {
		const manager = await createSessionManager(
			args({ resume: "019ea530", noSession: true }),
			"/current/project",
			stubSettings,
			async () => "unavailable",
			{ nativeFlagOwnership: "preliminary" },
		);
		expect(manager?.getEntries()).toEqual([]);
	});

	it.each(["path", "selector"] as const)(
		"preserves an unknown started-tool outcome in a CLI --fork via %s",
		async route => {
			const source = path.join(sessionDir, "source.jsonl");
			const timestamp = new Date().toISOString();
			const sourceEntries = [
				{ type: "session", version: 3, id: ID, timestamp, cwd },
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp,
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: "toolu_live", name: "bash", arguments: { command: "sleep 40" } }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude",
						stopReason: "toolUse",
						timestamp: Date.now(),
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				},
				{
					type: "custom",
					id: "m2",
					parentId: "m1",
					timestamp,
					customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
					data: { toolCallId: "toolu_live", toolName: "bash", startedAt: timestamp },
				},
			];
			const sourceText = `${sourceEntries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
			await Bun.write(source, sourceText);
			if (route === "selector") resolvesTo({ ...sessionInfo(ID, source, cwd), messageCount: 1 });

			const forked = await createSessionManager(
				args({ fork: route === "path" ? source : ID, sessionDir }),
				cwd,
				stubSettings,
			);
			const branch = forked!.getBranch();
			expect(branch.some(entry => entry.type === "message" && entry.message.role === "assistant")).toBe(true);
			expect(collectPendingToolCalls(branch)).toEqual([]);
			expect(await Bun.file(source).text()).toBe(sourceText);

			const persistedEntries = await loadEntriesFromFile(forked!.getSessionFile()!);
			expect(persistedEntries.find(entry => entry.type === "session")?.parentSession).toBe(ID);
			for (const entries of [branch, persistedEntries]) {
				const result = entries.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "toolu_live",
				);
				if (result?.type !== "message" || result.message.role !== "toolResult")
					throw new Error("expected the unknown tool result");
				expect(result.message.isError).toBe(true);
				expect(result.message).not.toHaveProperty("details");
				expect(JSON.stringify(result.message.content)).toContain("may still be running this tool");
			}
		},
	);

	it.each([
		{ label: "a missing source", streaming: false },
		{ label: "a vanished source on the streaming path", streaming: true },
	])("forkFrom rejects $label without writing a session (#11491)", async ({ streaming }) => {
		const missingPath = path.join(cwd, "ghost-zz9q.jsonl");
		const storage = new FileSessionStorage();
		if (streaming) {
			// A large stat routes the read to the streaming loader, which then finds nothing.
			const realStatSync = storage.statSync.bind(storage);
			vi.spyOn(storage, "statSync").mockImplementation(((filePath: string) =>
				filePath === missingPath
					? { size: 8 * 1024 * 1024, mtimeMs: Date.now(), mtime: new Date() }
					: realStatSync(filePath)) as typeof storage.statSync);
		}
		const caught = await SessionManager.forkFrom(missingPath, cwd, sessionDir, storage).catch((err: unknown) => err);
		expect(caught).toBeInstanceOf(ForkSourceNotFoundError);
		expect(caught).toMatchObject({ message: `Session "${missingPath}" not found.` });
		expect(await sessionFiles()).toEqual([]);
	});

	// Windows reports a path through a regular file as ENOENT, never ENOTDIR.
	it.skipIf(process.platform === "win32")(
		"propagates ENOTDIR on ordinary session loads when throwIfMissing is false (#11491)",
		async () => {
			await Bun.write(path.join(cwd, "file.txt"), "not a directory");
			await expect(loadSessionFile(path.join(cwd, "file.txt", "child.jsonl"))).rejects.toMatchObject({
				code: "ENOTDIR",
			});
		},
	);
});
