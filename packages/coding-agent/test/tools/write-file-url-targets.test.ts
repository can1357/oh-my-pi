import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { InternalUrlRouter, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as vaultProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { resolveWriteTarget, WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const VERDICT = "verdict: REJECT\n";
let tmpDir: string;
let artifactsDir: string;
let vaultRoot: string;
let reviewerOutput: string;
let session: ToolSession;

function resultText(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

beforeEach(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-url-targets-"));
	artifactsDir = path.join(tmpDir, "artifacts");
	vaultRoot = path.join(tmpDir, "vault");
	reviewerOutput = path.join(artifactsDir, "Reviewer.md");
	await Bun.write(reviewerOutput, VERDICT);
	await fs.mkdir(path.join(vaultRoot, "Folder"), { recursive: true });
	VaultProtocolHandler.resetForTests();
	InternalUrlRouter.resetForTests();
	VaultProtocolHandler.setVaultDirectoryForTests({ Work: vaultRoot });
	vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
	session = {
		cwd: tmpDir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(tmpDir, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => artifactsDir,
		settings: Settings.isolated({ "edit.mode": "replace", "edit.enforceSeenLines": false }),
	};
});

afterEach(async () => {
	vi.restoreAllMocks();
	VaultProtocolHandler.resetForTests();
	InternalUrlRouter.resetForTests();
	await removeWithRetries(tmpDir);
});

describe("write to file-backed internal URLs", () => {
	it("rejects a whitespace-prefixed unknown URL during resolution and execution", async () => {
		const target = " https://example.com/file";
		await expect(resolveWriteTarget(target, async value => path.resolve(tmpDir, value))).rejects.toThrow(
			"Unknown URI-like write target",
		);
		await expect(new WriteTool(session).execute("write", { path: target, content: "data" })).rejects.toThrow(
			"Unknown URI-like write target",
		);
	});

	it("writes vault:// through the file pipeline at write tier, creating parents and naming the URL", async () => {
		const tool = new WriteTool(session);
		const args = { path: "vault://Work/new/deep/note.md", content: "# Note\n" };

		expect(tool.approval(args)).toBe("write");
		expect(await tool.permissionLocations(args)).toEqual([{ path: path.join(vaultRoot, "new", "deep", "note.md") }]);
		const text = resultText(await tool.execute("vault-write", args));

		expect(await Bun.file(path.join(vaultRoot, "new", "deep", "note.md")).text()).toBe("# Note\n");
		expect(text).toContain("vault://Work/new/deep/note.md");
		expect(text).not.toContain(vaultRoot);
	});

	it("refuses vault:// writes while vault.enabled is off", async () => {
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(false);
		const args = { path: "vault://Work/note.md", content: "x\n" };

		await expect(new WriteTool(session).execute("off", args)).rejects.toThrow("vault:// is disabled");
		expect(await fs.exists(path.join(vaultRoot, "note.md"))).toBe(false);
	});

	it("refuses a URL write that resolves to an existing directory", async () => {
		await fs.mkdir(path.join(artifactsDir, "local", "drafts"), { recursive: true });

		for (const url of ["vault://Work/Folder", "local://drafts"]) {
			expect(await new WriteTool(session).permissionLocations({ path: url, content: "x\n" })).toEqual([]);
			const scheme = url.slice(0, url.indexOf(":"));
			await expect(new WriteTool(session).execute("dir", { path: url, content: "x\n" })).rejects.toThrow(
				`${scheme}:// URL must resolve to a file`,
			);
		}
		expect((await fs.stat(path.join(vaultRoot, "Folder"))).isDirectory()).toBe(true);
	});

	it("writes and reads cwd-prefixed local:// in session storage, not a `local:` directory in cwd", async () => {
		const cwd = path.join(tmpDir, "repo");
		await fs.mkdir(cwd);
		const repoSession = { ...session, cwd };
		const prefixed = `${cwd}/local://rules.md`;

		await new WriteTool(repoSession).execute("w", { path: prefixed, content: "shared rules\n" });
		const text = resultText(await new ReadTool(repoSession).execute("r", { path: prefixed }));

		expect(await Bun.file(path.join(artifactsDir, "local", "rules.md")).text()).toBe("shared rules\n");
		expect(await fs.readdir(cwd)).toEqual([]);
		expect(text).toContain("shared rules");
	});
});

describe("file-editing tools refuse handler-owned URL writes", () => {
	it.each([
		["replace", "agent://Reviewer", { path: "agent://Reviewer", old_string: "REJECT", new_string: "APPROVE" }],
		["replace", "proc://web", { path: "proc://web", old_string: "a", new_string: "b" }],
		["hashline", "agent://Reviewer", { input: "[agent://Reviewer]\nPUT 1.=1:\n+verdict: APPROVE\n" }],
		["hashline", "agent://Reviewer", { input: "[agent://Reviewer#]\nPUT 1.=1:\n+verdict: APPROVE\n" }],
	] as const)("%s edit of %s points at `write` and leaves the file untouched", async (mode, url, args) => {
		const result = await new EditTool(session, mode).execute("tamper", args);

		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain(`${url} is written through \`write\`, not edited`);
		expect(await Bun.file(reviewerOutput).text()).toBe(VERDICT);
	});

	it("edit and ast_edit approvals deny read-only URL targets at the gate", () => {
		const ops = [{ pat: "a($A)", out: "b($A)" }];

		for (const decision of [
			new EditTool(session, "replace").approval({ path: "history://Worker", old_string: "a", new_string: "b" }),
			new EditTool(session, "hashline").approval({ input: "[src/a.ts#AB12]\nMV history://Worker" }),
			new AstEditTool(session).approval({ ops, paths: ["src/a.ts", "history://Worker"] }),
		]) {
			expect(decision).toMatchObject({ policy: "deny" });
		}
		expect(new AstEditTool(session).approval({ ops, paths: ["src/a.ts"] })).toBe("write");
	});

	it("ast_edit refuses URLs whose located file tools may not write", async () => {
		await Bun.write(reviewerOutput, "legacyWrap(x, value)\n");
		const ops = [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }];

		for (const url of ["agent://Reviewer", "history://Worker"]) {
			await expect(new AstEditTool(session).execute("ast", { ops, paths: [url] })).rejects.toThrow(
				`Cannot rewrite ${url}`,
			);
		}
		expect(await Bun.file(reviewerOutput).text()).toBe("legacyWrap(x, value)\n");
	});
});
