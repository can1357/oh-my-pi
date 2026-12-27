import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { FindTool } from "@oh-my-pi/pi-coding-agent/tools/jfind";
import { resolveToolSearchScope } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { headlessToolSession as toolSession } from "../helpers/ucodingagen7";

// Approval is pure over its args, and the write selector reject throws before any SSH access.
const session = toolSession({ enableLsp: false });

beforeAll(async () => {
	await Settings.init({ inMemory: true });
});

// A delimited grep path is one entry at approval time (expansion happens later), so the check scans substrings;
// unvalidated args may still carry a list or the legacy `paths` key. A hashline `[path#TAG]` must not dodge exec.
it.each([
	[ReadTool, { path: "ssh://icaro/etc/hostname" }, "exec"],
	[ReadTool, { path: "/etc/hostname" }, "read"],
	[ReadTool, { path: "local://notes" }, "read"],
	[ReadTool, {}, "read"],
	[GrepTool, { path: "src,ssh://icaro/etc/hosts" }, "exec"],
	[GrepTool, { path: "src;ssh://icaro/etc/hosts" }, "exec"],
	[GrepTool, { path: ["src", "ssh://icaro/etc/hosts"] }, "exec"],
	[GrepTool, { paths: "src,ssh://icaro/etc/hosts" }, "exec"],
	[GrepTool, { path: '["src","ssh:\\/\\/icaro\\/etc\\/hosts"]' }, "exec"],
	[GrepTool, { path: "src,lib" }, "read"],
	[GrepTool, {}, "read"],
	// find/glob/ast_grep share grep's search-path tiering; pin that each routes through it.
	...[FindTool, GlobTool, AstGrepTool].flatMap(Tool => [
		[Tool, { path: "src,ssh://icaro/etc" }, "exec"] as const,
		[Tool, { path: "src" }, "read"] as const,
	]),
	[WriteTool, { path: "ssh://icaro/tmp/x" }, "exec"],
	[WriteTool, { path: "[ssh://icaro/tmp/x#ABCD]" }, "exec"],
	[WriteTool, { path: "/tmp/local-file.txt" }, "write"],
] as const)("ssh:// approval: %p %j -> %s", (Tool, args, tier) => {
	const approval: unknown = new Tool(session).approval;
	if (typeof approval !== "function") throw new Error("expected a dynamic approval function");
	expect(approval(args)).toBe(tier);
});

describe("ssh:// is rejected before connecting", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("write rejects a line-range or malformed selector without any SSH op", async () => {
		const tool = new WriteTool(session);
		for (const path of ["ssh://icaro/tmp/f:1-20", "ssh://icaro/tmp/f:-10"]) {
			await expect(tool.execute("w", { path, content: "x" })).rejects.toThrow(/whole file/);
		}
	});

	// `InternalUrlRouter.resolve` opens the SSH connection; read/write-tier scopes must never reach it.
	it("resolveToolSearchScope (ast_grep + ast_edit) throws on ssh:// without resolving", async () => {
		const spy = vi.spyOn(InternalUrlRouter.instance(), "resolve").mockRejectedValue(new Error("must not resolve"));
		const scope = (tier: "read" | "write", internalUrlAction: "search" | "rewrite") =>
			resolveToolSearchScope({
				rawPaths: ["ssh://h/x"],
				cwd: os.tmpdir(),
				internalUrlAction,
				filesystem: new InternalUrlFilesystem({ context: {}, tier }),
				fileWritableOnly: tier === "write",
			});
		await expect(scope("read", "search")).rejects.toThrow(
			"Cannot search ssh://h/x: ssh:// access needs exec approval",
		);
		await expect(scope("write", "rewrite")).rejects.toThrow("Cannot rewrite ssh://h/x: ssh:// URLs are not editable");
		expect(spy).not.toHaveBeenCalled();
	});
});
