/**
 * End-to-end proof of the `registerFileWriteFallback`/`registerFileDeleteFallback` seams: a real extension
 * on a real `createAgentSession` session intercepting a real kernel EACCES.
 * - `write` targets a NEW file inside a `0o500` directory (creating needs dir-write).
 * - `edit` overwriting an EXISTING file needs the file itself locked `0o400`: Bun rewrites the existing
 *   inode, so a locked directory alone does not block it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { FileWriteFallbackRequest } from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import {
	bareSessionOptions,
	initializeRunnerForTest,
	noopContextActions,
	noopExtensionActions,
} from "./helpers/sdk-bare-session";

const HASHLINE_HEADER_LINE = /^\[([^#\r\n]+)#([0-9A-F]{4})\]$/;

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(b => b.type === "text")
		.map(b => b.text ?? "")
		.join("\n");
}

/** Runs `fn` with `target` temporarily writable, standing in for an out-of-process privileged broker. */
function unlocked(target: string, lockedMode: number, fn: () => void): void {
	fs.chmodSync(target, 0o700);
	try {
		fn();
	} finally {
		fs.chmodSync(target, lockedMode);
	}
}

/** A fallback handler that records each request and applies it with `target` briefly unlocked. */
function broker<R extends { dst: string }>(target: string, lockedMode: number, apply: (req: R) => void) {
	const received: R[] = [];
	const handler = async (req: R) => {
		received.push(req);
		unlocked(target, lockedMode, () => apply(req));
		return true;
	};
	return { received, handler };
}

const brokerWrite = (target: string, lockedMode = 0o500) =>
	broker<FileWriteFallbackRequest>(target, lockedMode, req => fs.writeFileSync(req.dst, req.content));
const brokerDelete = (target: string) => broker<{ dst: string }>(target, 0o500, req => fs.rmSync(req.dst));

describe("registerFileWriteFallback end-to-end (real extension, real session)", () => {
	const tempDirs: string[] = [];
	const locked: string[] = [];
	const sessions: AgentSession[] = [];
	let modelRegistry!: ModelRegistry;
	let registryAuthDir: string;

	// The seam brokers a symlink-RESOLVED path and macOS `os.tmpdir()` sits under the `/var` link.
	const makeTempDir = (): string => {
		const created = path.join(os.tmpdir(), `pi-file-write-fallback-e2e-${Snowflake.next()}`);
		fs.mkdirSync(created, { recursive: true });
		const tempDir = fs.realpathSync.native(created);
		tempDirs.push(tempDir);
		return tempDir;
	};

	/** Tighten a mode; `afterEach` restores it before removal. */
	const lock = (target: string, mode: number): string => {
		locked.push(target);
		fs.chmodSync(target, mode);
		return target;
	};

	const lockedDir = (tempDir: string, name: string, files: Record<string, string> = {}): string => {
		const dir = path.join(tempDir, name);
		fs.mkdirSync(dir, { recursive: true });
		for (const file in files) fs.writeFileSync(path.join(dir, file), files[file]!);
		return lock(dir, 0o500);
	};

	// Mode bits constrain neither root nor Windows.
	const itDenied = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);

	const startSession = async (tempDir: string, factory?: ExtensionFactory) => {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "edit.mode": "hashline" }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			extensions: factory ? [factory] : [],
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		sessions.push(session);
		initializeRunnerForTest(session.extensionRunner);
		const run = async (tool: string, args: Record<string, unknown>) => {
			const result = await (session.getToolByName(tool) as AgentTool).execute(`call-${tool}`, args);
			expect(result.isError).not.toBe(true);
			return result;
		};
		const readHeader = async (target: string) => {
			const header = resultText(await run("read", { path: target })).split("\n")[0] ?? "";
			expect(header).toMatch(HASHLINE_HEADER_LINE);
			return header;
		};
		/** Reads `source` to seed its snapshot tag, then applies the hashline `ops` to it. */
		const edit = async (source: string, ...ops: string[]) =>
			run("edit", { input: [await readHeader(source), ...ops, ""].join("\n") });
		return { session, run, edit };
	};

	beforeAll(async () => {
		registryAuthDir = path.join(os.tmpdir(), `pi-file-write-fallback-e2e-auth-${Snowflake.next()}`);
		fs.mkdirSync(registryAuthDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(registryAuthDir));
	});

	afterAll(() => {
		modelRegistry.authStorage.close();
		removeSyncWithRetries(registryAuthDir);
	});

	// Restore modes BEFORE removal: on macOS/Linux removing a 0o500 tree throws and strands the rest.
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const target of locked.splice(0)) {
			try {
				fs.chmodSync(target, 0o700);
			} catch {
				// Already gone.
			}
		}
		for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
	});

	itDenied(
		"write: a permission-denied create succeeds through a registered fallback, and a follow-up hashline edit on the real path works",
		async () => {
			const tempDir = makeTempDir();
			const dir = lockedDir(tempDir, "locked-write");
			const ownSessionIds: string[] = [];
			const { received, handler } = brokerWrite(dir);
			const { run } = await startSession(tempDir, pi => {
				pi.registerFileWriteFallback(async (req, ctx) => {
					ownSessionIds.push(ctx.sessionManager.getSessionId());
					return handler(req);
				});
			});

			const targetPath = path.join(dir, "new-file.txt");
			const content = "export const value = 42;\n";
			const writeResult = await run("write", { path: targetPath, content });

			// The request names the issuing session, which only matches `ctx` when the tool scope is entered.
			expect(received).toEqual([expect.objectContaining({ dst: targetPath, content, sessionId: ownSessionIds[0] })]);
			expect(ownSessionIds[0]).toMatch(/./);
			expect(fs.readFileSync(targetPath, "utf8")).toBe(content);
			const headerLine = resultText(writeResult).split("\n")[0] ?? "";
			expect(headerLine).toMatch(HASHLINE_HEADER_LINE);

			// The edit only works if the snapshot was recorded under the real path.
			await run("edit", { input: `${headerLine}\nPUT 1-1:\n+export const value = 43;\n` });
			expect(fs.readFileSync(targetPath, "utf8")).toBe("export const value = 43;\n");
		},
	);

	itDenied(
		"edit: a permission-denied overwrite of an existing file succeeds through a registered fallback",
		async () => {
			const tempDir = makeTempDir();
			const targetPath = path.join(tempDir, "existing.txt");
			fs.writeFileSync(targetPath, "export const enabled = false;\n");
			lock(targetPath, 0o400);
			const { received, handler } = brokerWrite(targetPath, 0o400);
			const { edit } = await startSession(tempDir, pi => pi.registerFileWriteFallback(handler));

			await edit(targetPath, "PUT 1-1:", "+export const enabled = true;");
			expect(received.map(r => [r.dst, r.content])).toEqual([[targetPath, "export const enabled = true;\n"]]);
			expect(fs.readFileSync(targetPath, "utf8")).toBe("export const enabled = true;\n");
		},
	);

	itDenied("edit: a permission-denied write fallback cannot await its own restart", async () => {
		const tempDir = makeTempDir();
		const targetPath = path.join(tempDir, "restart.txt");
		fs.writeFileSync(targetPath, "export const enabled = false;\n");
		lock(targetPath, 0o400);
		const { handler } = brokerWrite(targetPath, 0o400);
		let restartError = "";
		const { session, edit } = await startSession(tempDir, pi => {
			pi.registerFileWriteFallback(async (req, ctx) => {
				try {
					await ctx.restart();
				} catch (error) {
					restartError = error instanceof Error ? error.message : String(error);
				}
				return handler(req);
			});
		});
		const pendingRestart = Promise.withResolvers<void>();
		let restartCalls = 0;
		const runner = session.extensionRunner;
		if (!runner) throw new Error("expected extension runner");
		runner.initialize(
			noopExtensionActions(),
			{
				...noopContextActions(),
				restart: () => {
					restartCalls++;
					return pendingRestart.promise;
				},
			},
			undefined,
			undefined,
			"tui",
		);

		// A fallback that reached the host would wait forever while native edit execution waited
		// for the fallback. The guard instead rejects and lets the broker finish the edit.
		await edit(targetPath, "PUT 1-1:", "+export const enabled = true;");
		expect(restartCalls).toBe(0);
		expect(restartError).toContain("ctx.restart() cannot be awaited from a tool or agent-loop event handler");
		expect(fs.readFileSync(targetPath, "utf8")).toBe("export const enabled = true;\n");
	});

	// `MV` writes the destination directly (no LSP writethrough), then unlinks the source.
	itDenied("edit: a hashline MV into an unwritable directory succeeds through a registered fallback", async () => {
		const tempDir = makeTempDir();
		const sourcePath = path.join(tempDir, "source.txt");
		fs.writeFileSync(sourcePath, "export const stage = 1;\n");
		const dir = lockedDir(tempDir, "locked-move");
		const destPath = path.join(dir, "moved.txt");
		const { received, handler } = brokerWrite(dir);
		const { edit } = await startSession(tempDir, pi => pi.registerFileWriteFallback(handler));

		await edit(sourcePath, "PUT 1-1:", "+export const stage = 2;", `MV ${destPath}`);
		expect(received.map(r => [r.dst, r.content])).toEqual([[destPath, "export const stage = 2;\n"]]);
		expect(fs.readFileSync(destPath, "utf8")).toBe("export const stage = 2;\n");
		expect(fs.existsSync(sourcePath)).toBe(false);
	});

	it("edit: a hashline MV with no handler registered behaves exactly as before", async () => {
		const tempDir = makeTempDir();
		const sourcePath = path.join(tempDir, "plain-source.txt");
		fs.writeFileSync(sourcePath, "export const stage = 1;\n");
		const destPath = path.join(tempDir, "nested", "plain-dest.txt");
		const { edit } = await startSession(tempDir);

		await edit(sourcePath, "PUT 1-1:", "+export const stage = 2;", `MV ${destPath}`);
		expect(fs.readFileSync(destPath, "utf8")).toBe("export const stage = 2;\n");
		expect(fs.existsSync(sourcePath)).toBe(false);
	});

	// A delete routed to a write handler would truncate the file instead of removing it.
	itDenied("edit: a permission-denied REM succeeds through a registered delete fallback", async () => {
		const tempDir = makeTempDir();
		const dir = lockedDir(tempDir, "locked-rem", { "doomed.txt": "export const stage = 1;\n" });
		const targetPath = path.join(dir, "doomed.txt");
		const writeCalls: string[] = [];
		const { received, handler } = brokerDelete(dir);
		const { edit } = await startSession(tempDir, pi => {
			pi.registerFileWriteFallback(async req => {
				writeCalls.push(req.dst);
				return false;
			});
			pi.registerFileDeleteFallback(handler);
		});

		await edit(targetPath, "REM");
		expect(received.map(r => r.dst)).toEqual([targetPath]);
		expect(writeCalls).toEqual([]);
		expect(fs.existsSync(targetPath)).toBe(false);
	});

	// `HashlineFilesystem.move` unlinks the source as a separate primitive; only the delete seam covers it.
	itDenied(
		"edit: a hashline MV OUT of an undeletable directory removes the source through the delete seam",
		async () => {
			const tempDir = makeTempDir();
			const dir = lockedDir(tempDir, "locked-source", { "escaping.txt": "export const stage = 1;\n" });
			const sourcePath = path.join(dir, "escaping.txt");
			const destPath = path.join(tempDir, "escaped.txt");
			const { received, handler } = brokerDelete(dir);
			const { edit } = await startSession(tempDir, pi => pi.registerFileDeleteFallback(handler));

			await edit(sourcePath, "PUT 1-1:", "+export const stage = 2;", `MV ${destPath}`);
			expect(received.map(r => r.dst)).toEqual([sourcePath]);
			expect(fs.readFileSync(destPath, "utf8")).toBe("export const stage = 2;\n");
			expect(fs.existsSync(sourcePath)).toBe(false);
		},
	);

	// The registry sees one trampoline per extension, so per-handler isolation must live inside it.
	itDenied("write: a throwing handler does not skip later handlers from the SAME extension", async () => {
		const tempDir = makeTempDir();
		const dir = lockedDir(tempDir, "locked-order");
		const order: string[] = [];
		const { handler } = brokerWrite(dir);
		const { run } = await startSession(tempDir, pi => {
			pi.registerFileWriteFallback(async () => {
				order.push("throws");
				throw new Error("first handler blew up");
			});
			pi.registerFileWriteFallback(async () => {
				order.push("declines");
				return false;
			});
			pi.registerFileWriteFallback(async req => {
				order.push("brokers");
				return handler(req);
			});
		});

		const targetPath = path.join(dir, "ordered.txt");
		await run("write", { path: targetPath, content: "export const value = 3;\n" });
		expect(order).toEqual(["throws", "declines", "brokers"]);
		expect(fs.readFileSync(targetPath, "utf8")).toBe("export const value = 3;\n");
	});

	// Handlers install once at initialize; a trampoline holding one context would report a stale cwd after `/move`.
	itDenied("write: a handler sees the session's CURRENT cwd, not the one captured at init", async () => {
		const tempDir = makeTempDir();
		const dir = lockedDir(tempDir, "locked-cwd");
		const seenCwds: string[] = [];
		const { handler } = brokerWrite(dir);
		const { session, run } = await startSession(tempDir, pi => {
			pi.registerFileWriteFallback(async (req, ctx) => {
				seenCwds.push(ctx.cwd);
				return handler(req);
			});
		});
		const moved = path.join(tempDir, "moved-workspace");
		fs.mkdirSync(moved, { recursive: true });
		spyOn(session.sessionManager, "getCwd").mockReturnValue(moved);

		await run("write", { path: path.join(dir, "after-move.txt"), content: "export const value = 4;\n" });
		expect(seenCwds).toEqual([moved]);
	});
});
