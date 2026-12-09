import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, tryAcquireProjectMoveLock } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";

const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

function withIsolatedAgentDir(run: (dir: TempDir) => void): void {
	using dir = TempDir.createSync("omp-move-lock-");
	const previous = getAgentDir();
	const xdg = XDG_KEYS.map(key => [key, process.env[key]] as const);
	for (const key of XDG_KEYS) delete process.env[key];
	setAgentDir(dir.join("agent"));
	try {
		fs.mkdirSync(getAgentDir(), { recursive: true });
		run(dir);
	} finally {
		for (const [key, value] of xdg) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		setAgentDir(previous);
	}
}

it("claims a draft when the sessions root cannot be used", () => {
	withIsolatedAgentDir(dir => {
		fs.writeFileSync(getSessionsDir(), "");
		const storage = new FileSessionStorage();
		const release = storage.claimSession(crypto.randomUUID(), dir.join("thread", "session.jsonl"), {
			draftCwd: dir.path(),
		});
		expect(release).toBeFunction();
		release?.();
	});
});

it("serializes a draft claim against a held project-move lock", () => {
	withIsolatedAgentDir(dir => {
		fs.writeFileSync(getSessionsDir(), "");
		const id = crypto.randomUUID();
		const sessionPath = dir.join("thread", "session.jsonl");
		const storage = new FileSessionStorage();
		const lock = tryAcquireProjectMoveLock();
		expect(lock).not.toBeNull();
		try {
			expect(() => storage.claimSession(id, sessionPath, { draftCwd: dir.path() })).toThrow(
				"Cannot start an OMP session during a project move",
			);
		} finally {
			lock?.release();
		}
		const release = storage.claimSession(id, sessionPath, { draftCwd: dir.path() });
		expect(release).toBeFunction();
		release?.();
	});
});

it("refuses a start while a 19.4.x process holds the legacy lock", () => {
	withIsolatedAgentDir(() => {
		fs.mkdirSync(getSessionsDir(), { recursive: true });
		const legacy = tryAcquireFileLock(path.join(getSessionsDir(), ".project-move"));
		expect(legacy).not.toBeNull();
		try {
			expect(tryAcquireProjectMoveLock()).toBeNull();
		} finally {
			legacy?.release();
		}
	});
});
