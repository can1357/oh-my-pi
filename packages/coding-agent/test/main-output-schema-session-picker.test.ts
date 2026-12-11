import { afterEach, expect, it, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-store";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeSessionFile } from "./helpers/Ucodingagen27";

afterEach(() => clearOmpExtensionCliRoots());

async function launch(temp: TempDir, flags: string[], store?: ForeignSessionStore) {
	const raw = [
		...flags,
		"--print",
		"--output-schema",
		'{"type":"object"}',
		"--no-extensions",
		"--no-skills",
		"--no-rules",
		"--no-tools",
		"--no-lsp",
		"q",
	];
	const parsed = parseArgs(raw);
	parsed.sessionDir = temp.path();
	const auth = await AuthStorage.create(temp.join("auth.db"));
	const exited = new Error("process.exit called");
	const exitCodes: number[] = [];
	let stdout = "";
	let stderr = "";
	vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		stdout += String(chunk);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr += String(chunk);
		return true;
	});
	vi.spyOn(process, "exit").mockImplementation(code => {
		exitCodes.push(Number(code ?? 0));
		throw exited;
	});
	const selectSession = vi.fn(async () => null);
	try {
		await expect(
			runRootCommand(parsed, raw, {
				discoverAuthStorage: async () => auth,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
				selectSession,
				...(store ? { createForeignSessionStore: () => store } : {}),
			}),
		).rejects.toBe(exited);
		return { exitCodes, stdout, stderr, selectSession };
	} finally {
		vi.restoreAllMocks();
		auth.close();
	}
}

it("refuses the native session picker in a schema launch with saved sessions", async () => {
	using temp = TempDir.createSync("omp-schema-picker-");
	await writeSessionFile(temp, "existing-session");
	const { exitCodes, stdout, stderr, selectSession } = await launch(temp, ["--resume"]);
	expect(selectSession).not.toHaveBeenCalled();
	expect(exitCodes).toEqual([2]);
	expect(stdout).toBe("");
	expect(stderr).toContain("--output-schema cannot open the session picker; pass a session id to --resume.");
}, 15_000);

it("refuses the foreign import picker in a schema launch", async () => {
	using temp = TempDir.createSync("omp-schema-foreign-picker-");
	const store: ForeignSessionStore = {
		source: "claude",
		list: async () => [
			{ source: "claude", id: "s", path: "/tmp/s", cwd: "/tmp", created: new Date(0), modified: new Date(0) },
		],
		load: async () => {
			throw new Error("imported");
		},
	};
	const { exitCodes, stdout, stderr, selectSession } = await launch(temp, ["--from-claude"], store);
	expect(selectSession).not.toHaveBeenCalled();
	expect(exitCodes).toEqual([2]);
	expect(stdout).toBe("");
	expect(stderr).toContain("--output-schema cannot open the session picker; --from-claude");
}, 15_000);

it("still exits 4 before any picker when there are no sessions at all", async () => {
	using temp = TempDir.createSync("omp-schema-no-sessions-");
	// The global probe would otherwise read the developer's real sessions.
	vi.spyOn(SessionManager, "listAllForPicker").mockResolvedValue({ sessions: [], complete: Promise.resolve([]) });
	const { exitCodes, selectSession } = await launch(temp, ["--resume"]);
	expect(selectSession).not.toHaveBeenCalled();
	expect(exitCodes).toEqual([4]);
}, 15_000);
