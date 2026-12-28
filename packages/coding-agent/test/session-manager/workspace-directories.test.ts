import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	additionalWorkspaceDirectories,
	normalizeSessionWorkspace,
} from "@oh-my-pi/pi-coding-agent/session/session-workspace";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

async function makeDurable(session: SessionManager): Promise<string> {
	session.appendMessage(makeAssistantMessage());
	await session.flush();
	return session.getSessionFile()!;
}

function readHeader(file: string): { additionalDirectories?: string[] } {
	return JSON.parse(fs.readFileSync(file, "utf8").split("\n")[1]!);
}

describe("normalizeSessionWorkspace / additionalWorkspaceDirectories", () => {
	it("places cwd first, dedupes, resolves relative against cwd, and expands ~", () => {
		const cwd = "/home/user/proj";
		const workspace = normalizeSessionWorkspace({
			cwd,
			directories: ["/home/user/other", cwd, "/home/user/other", "../sibling", "~/docs"],
		});
		expect(workspace.cwd).toBe(path.resolve(cwd));
		const extra = [
			path.resolve("/home/user/other"),
			path.resolve("/home/user/sibling"),
			path.join(process.env.HOME ?? os.homedir(), "docs"),
		];
		expect(workspace.directories).toEqual([path.resolve(cwd), ...extra]);
		expect(additionalWorkspaceDirectories(workspace)).toEqual(extra);
		expect(additionalWorkspaceDirectories(normalizeSessionWorkspace({ cwd: "/a" }))).toEqual([]);
	});
});

describe("SessionManager workspace directories", () => {
	it("setAdditionalDirectories excludes cwd and clears stale roots on an empty list", async () => {
		const session = SessionManager.inMemory();
		await session.setAdditionalDirectories(["/some/other", session.getCwd()]);
		expect(session.getAdditionalDirectories()).toEqual([path.resolve("/some/other")]);
		await session.setAdditionalDirectories([]);
		expect(session.getAdditionalDirectories()).toEqual([]);
	});

	it("add rejects cwd, resolves and dedupes; remove matches ~ paths and returns null when absent", async () => {
		const session = SessionManager.inMemory();
		await expect(session.addWorkspaceDirectory(session.getCwd())).rejects.toThrow(/primary workspace root/);
		expect(await session.addWorkspaceDirectory("/another/repo")).toBe(path.resolve("/another/repo"));
		expect(await session.addWorkspaceDirectory("/another/repo")).toBeNull();
		expect(session.getAdditionalDirectories()).toEqual([path.resolve("/another/repo")]);

		await session.addWorkspaceDirectory("~/projects");
		expect(await session.removeWorkspaceDirectory("~/projects")).toBe(path.join(os.homedir(), "projects"));
		expect(await session.removeWorkspaceDirectory("/another/repo")).toBe(path.resolve("/another/repo"));
		expect(session.getAdditionalDirectories()).toEqual([]);
		expect(await session.removeWorkspaceDirectory("/another/repo")).toBeNull();
	});

	it("keeps seeded roots in memory until durable, then persists them across reopen and fork", async () => {
		using tempDir = TempDir.createSync("pi-session-workspace-lazy-");
		const root = tempDir.path();
		const session = SessionManager.create(root, root);
		await session.setAdditionalDirectories([path.join(root, "extra")]);
		await session.addWorkspaceDirectory(path.join(root, "extra2"));
		await session.addWorkspaceDirectory("ssh://buildbox/~/shared%20project/");
		expect(await session.addWorkspaceDirectory("ssh://buildbox/~/shared project")).toBeNull();
		// Seeding roots must not materialize an empty resumable session file.
		expect(fs.readdirSync(root).filter(f => f.endsWith(".jsonl"))).toEqual([]);

		const file = await makeDurable(session);
		const expected = [path.join(root, "extra"), path.join(root, "extra2"), "ssh://buildbox/~/shared%20project"];
		const reopened = await SessionManager.open(file);
		expect(reopened.getCwd()).toBe(root);
		expect(reopened.getAdditionalDirectories()).toEqual(expected);
		const forked = await SessionManager.forkFrom(file, root, root);
		expect(forked.getAdditionalDirectories()).toEqual(expected);
	});

	it("rewrites the header on a durable session, clearing the field when the last root is removed", async () => {
		using tempDir = TempDir.createSync("pi-session-workspace-resume-");
		const root = tempDir.path();
		const session = SessionManager.create(root, root);
		const file = await makeDurable(session);

		await session.setAdditionalDirectories([path.join(root, "added")]);
		expect(readHeader(file).additionalDirectories).toEqual([path.join(root, "added")]);
		await session.removeWorkspaceDirectory(path.join(root, "added"));
		expect(readHeader(file).additionalDirectories).toBeUndefined();
	});
});
