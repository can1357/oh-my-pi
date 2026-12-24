import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { SessionProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/session-protocol";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type InternalResource,
	InternalUrlRouter,
	type ProtocolHandler,
	type SchemeSpec,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { registerArtifactsDir } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

const resolveNothing = async (): Promise<InternalResource> => {
	throw new Error("fixture:// never resolves");
};

const fileWrite: NonNullable<SchemeSpec["write"]> = {
	via: "file",
	payload: "text",
	scope: "workspace",
	tier: () => "write",
};

function fixture(spec: SchemeSpec, hooks: Partial<ProtocolHandler> = {}): ProtocolHandler {
	return { scheme: "fixture", spec, resolve: resolveNothing, ...hooks };
}

afterEach(() => {
	InternalUrlRouter.resetForTests();
});

describe("InternalUrlRouter.register invariants", () => {
	const locate = async (): Promise<string | null> => "/tmp/fixture";

	const fileSpec = { backing: "file", selectors: "lines", immutable: false, write: fileWrite } as const;
	const virtualSpec = { backing: "virtual", selectors: "lines", immutable: false } as const;
	const write = async () => {};

	it.each([
		[fixture(virtualSpec, { write }), "fixture:// handler has write() but spec.write.via is absent"],
		[fixture(fileSpec, { locate, write }), 'fixture:// handler has write() but spec.write.via is "file"'],
		[
			fixture({ ...virtualSpec, write: { ...fileWrite, via: "handler" } }),
			'spec.write.via is "handler" but the handler lacks write()',
		],
		[fixture({ ...virtualSpec, write: fileWrite }, { locate }), 'requires backing "file", not "virtual"'],
		[fixture(fileSpec), "requires a locate() hook"],
		[fixture({ ...fileSpec, immutable: true }, { locate }), "contradicts spec.immutable"],
		[
			fixture({ ...fileSpec, write: { ...fileWrite, scope: "sandbox" } }, { locate }),
			"requires spec.linkable and a locateSync()",
		],
	] as const)("rejects an inconsistent scheme declaration (%#)", (handler, diagnostic) => {
		const router = InternalUrlRouter.instance();
		expect(() => router.register(handler)).toThrow(diagnostic);
		expect(router.canHandle("fixture://x")).toBe(false);
	});

	it("registers a mutable file-backed scheme whose tools own the writes", () => {
		const router = InternalUrlRouter.instance();
		router.register(fixture(fileSpec, { locate }));
		expect(router.canHandle("fixture://x")).toBe(true);
		expect(router.fileWritable("fixture://x")).toBe(true);
		expect(router.isBuiltin("fixture")).toBe(false);
		expect(router.isBuiltin("LOCAL")).toBe(true);
	});

	it.each([RuleProtocolHandler, SessionProtocolHandler])(
		"refuses a built-in scheme that does not say which file its URLs open (%p)",
		handler => {
			// The constructor registers the built-in schemes through the same check.
			const naming = Object.getOwnPropertyDescriptor(handler.prototype, "openedNames");
			if (!naming) throw new Error("the handler names no file");
			Object.defineProperty(handler.prototype, "openedNames", { ...naming, value: undefined });
			try {
				expect(() => new InternalUrlRouter()).toThrow("does not say which file a URL opens");
			} finally {
				Object.defineProperty(handler.prototype, "openedNames", naming);
			}
		},
	);

	it("accepts an outside handler written before openedNames existed, and reports it once", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const router = InternalUrlRouter.instance();
			router.register(fixture(fileSpec, { locate }));
			router.register(fixture(fileSpec, { locate }));
			expect(router.openedNames("fixture://a%2Ets")).toEqual(["fixture://a.ts"]);
			expect(warn).toHaveBeenCalledTimes(1);
			router.register({ ...fixture(fileSpec, { locate, openedNames: null }), scheme: "silent" });
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("InternalUrlRouter URL shape", () => {
	it("rewrites only single-slash aliases of schemes that declare one", () => {
		const router = InternalUrlRouter.instance();
		expect(router.normalize("local:/notes.md")).toBe("local://notes.md");
		expect(router.normalize("vault:/Work/a.md")).toBe("vault:/Work/a.md");
	});

	it("strips a filesystem path prefixed onto an aliasing scheme's URL", () => {
		const router = InternalUrlRouter.instance();
		expect(router.normalize("/home/me/repo/local://notes.md")).toBe("local://notes.md");
		expect(router.normalize("notes/local://a/b.md:10-20")).toBe("local://a/b.md:10-20");
		// The first prefixed scheme wins; a later `local://` is part of the URL's path.
		expect(router.normalize("/repo/local://a/b/local://notes.md")).toBe("local://a/b/local://notes.md");
		// Windows cwd spellings, and the bare session-local root.
		expect(router.normalize("C:\\repo\\local://rules.md")).toBe("local://rules.md");
		expect(router.normalize("C:/repo/local://rules.md")).toBe("local://rules.md");
		expect(router.normalize("/repo/local://")).toBe("local://");
		expect(router.canHandle("/repo/local://")).toBe(true);
		// A single slash after the scheme can be a real `local:` directory; leave it.
		expect(router.normalize("/home/me/repo/local:/notes.md")).toBe("/home/me/repo/local:/notes.md");
		// A prefix that is itself a URL, or a scheme without the alias, is not repaired.
		expect(router.normalize("https://host/local://x")).toBe("https://host/local://x");
		expect(router.normalize("/repo/skill://x")).toBe("/repo/skill://x");
	});

	it("never treats a URL query as a glob, but keeps path globs", () => {
		const router = InternalUrlRouter.instance();
		for (const url of [
			"vault://W?op=search&q=[x]",
			"vault://W?op=search&q=a/*.md",
			"issue://?search=fix*",
			"issue://owner/repo?state=closed",
			"vault://Work/a.md?op=backlinks",
		]) {
			expect(router.isGlob(url)).toBe(false);
		}
		for (const url of ["local://*.md", "local:/drafts/*.md", "memory://root/skills/?.md", "vault://Work/*.md?op=x"]) {
			expect(router.isGlob(url)).toBe(true);
		}
	});
});

describe("InternalUrlRouter.requireLocal diagnostics", () => {
	it("surfaces the handler's not-found detail for an unknown agent output id", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "router-require-local-"));
		const unregister = registerArtifactsDir(artifactsDir);
		try {
			await Bun.write(path.join(artifactsDir, "reviewer_0.md"), "report\n");
			await expect(InternalUrlRouter.instance().requireLocal("agent://reviewer_9", "find", {})).rejects.toThrow(
				"Cannot find agent://reviewer_9: Not found: reviewer_9",
			);
		} finally {
			unregister();
			await fs.rm(artifactsDir, { recursive: true, force: true });
		}
	});
});

describe("InternalUrlRouter write approval", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	it("denies writes to read-only schemes at the gate instead of prompting", () => {
		const session: ToolSession = {
			cwd: os.tmpdir(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
		const tool = new WriteTool(session);
		for (const target of ["history://Worker", "skill://docs/SKILL.md"]) {
			expect(resolveApproval(tool, { path: target, content: "x" }, "always-ask")).toMatchObject({
				policy: "deny",
				source: "tool",
			});
		}
		// Declared policies still decide: local:// is session scratch, approved at read tier.
		expect(resolveApproval(tool, { path: "local:/notes.md", content: "x" }, "always-ask").policy).toBe("allow");
		expect(resolveApproval(tool, { path: "notes.md", content: "x" }, "always-ask").policy).toBe("prompt");
	});
});
