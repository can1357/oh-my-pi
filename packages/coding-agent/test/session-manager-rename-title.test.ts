import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../src/session/session-manager.ts");

async function createSession(tempDir: TempDir): Promise<string> {
	const creator = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
	await creator.ensureOnDisk();
	creator.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
	const sessionFile = creator.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
	await creator.close();
	return sessionFile;
}

/** Reopens the session, asserts there is still exactly one session file, and returns what `inspect` reads. */
async function inspectReopened<T>(tempDir: TempDir, sessionFile: string, inspect: (manager: SessionManager) => T) {
	expect(fs.readdirSync(tempDir.path()).filter(name => name.endsWith(".jsonl"))).toHaveLength(1);
	const manager = await SessionManager.open(sessionFile, tempDir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		return inspect(manager);
	} finally {
		await manager.close();
	}
}

/**
 * Another live omp process that writes (claiming the cross-process ownership lease), prints "ready", and holds
 * the lease until killed. Managers in one process share a lease per session, so only a real second process contends.
 */
async function spawnHolder(tempDir: TempDir, sessionFile: string) {
	const script = tempDir.join("holder.ts");
	await Bun.write(
		script,
		[
			`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
			"const manager = await SessionManager.open(process.argv[2], undefined, undefined, { suppressBreadcrumb: true });",
			'manager.appendMessage({ role: "user", content: "holder turn", timestamp: Date.now() });',
			"await manager.flush();",
			'process.stdout.write("ready\\n");',
			"for await (const _ of console) {}",
			"await manager.close();",
		].join("\n"),
	);
	// Pass the live env explicitly: Bun's default is the startup snapshot, without test-time dir overrides.
	const holder = Bun.spawn([process.execPath, script, sessionFile], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	let buffered = "";
	const decoder = new TextDecoder();
	for await (const chunk of holder.stdout) {
		buffered += decoder.decode(chunk);
		if (buffered.includes("ready")) return holder;
	}
	throw new Error(`Holder exited before signaling readiness: ${await new Response(holder.stderr).text()}`);
}

describe("SessionManager.renameSessionTitle", () => {
	it("renames in place, returns the stored (normalized) title, and appends a title_change entry", async () => {
		using tempDir = TempDir.createSync("omp-rename-session-title-");
		const sessionFile = await createSession(tempDir);

		expect(await SessionManager.renameSessionTitle(sessionFile, "Foo  Bar")).toBe("Foo Bar");

		const reopened = await inspectReopened(tempDir, sessionFile, manager => ({
			name: manager.getSessionName(),
			titles: manager.getEntries().filter(entry => entry.type === "title_change"),
		}));
		expect(reopened.name).toBe("Foo Bar");
		expect(reopened.titles).toHaveLength(1);
		expect(reopened.titles[0]).toMatchObject({ title: "Foo Bar", source: "user" });
	});

	it("a second process holding the file blocks the rename", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using tempDir = TempDir.createSync("omp-rename-session-title-held-");
		const sessionFile = await createSession(tempDir);

		const holder = await spawnHolder(tempDir, sessionFile);
		try {
			expect(await SessionManager.renameSessionTitle(sessionFile, "Blocked")).toBeNull();
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
		}

		const reread = await inspectReopened(tempDir, sessionFile, manager => ({
			name: manager.getSessionName(),
			kinds: manager.getEntries().flatMap(entry => {
				if (entry.type === "title_change") return ["title_change"];
				return entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [];
			}),
		}));
		expect(reread).toEqual({ name: undefined, kinds: ["before", "holder turn"] });
	}, 30_000);
});
