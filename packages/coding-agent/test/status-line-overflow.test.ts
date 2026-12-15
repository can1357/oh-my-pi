/**
 * Status-line segments under pressure: the session name's accent follows the
 * `sessionAccent` setting, the path segment shrinks with its `maxLength`
 * option, and a bar too narrow for every segment drops the model before the
 * working directory.
 */
import { describe, expect, it } from "bun:test";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { segmentText, statusFacts, statusText } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

describe("status line segments under pressure", () => {
	it("paints the session name with the session accent only when enabled", () => {
		const nameTokens = (sessionAccent: boolean) =>
			(
				segmentView(
					"session_name",
					statusFacts({ sessionName: "Named session" }),
					effectiveStatusSettings({ preset: "custom", sessionAccent }),
				)?.look.pieces ?? []
			).flatMap(piece => ("t" in piece && piece.s ? [piece.s] : []));
		expect(nameTokens(true)).toContain("sessionAccent");
		expect(nameTokens(false)).toContain("accent");
		expect(nameTokens(false)).not.toContain("sessionAccent");
	});

	it("joins the plain bar's segments with the configured separator, a dot for the powerline styles", () => {
		const facts = statusFacts({ sessionName: "Named", usage: { ...statusFacts().usage, cost: 1.5 } });
		const bar = (separator?: StatusLineSettings["separator"]) =>
			statusText({ preset: "custom", leftSegments: [], rightSegments: ["session_name", "cost"], separator }, facts);
		expect(bar()).toMatch(/Named · .*\$1\.50/);
		expect(bar("powerline")).toMatch(/Named · .*\$1\.50/);
		expect(bar("pipe")).toMatch(/Named │ .*\$1\.50/);
		expect(bar("none")).toMatch(/Named {2}\S*\$1\.50/);
	});

	it("truncates the path with an ellipsis, narrowing monotonically down to a visible stub", () => {
		const cwd = "/home/user/omp-overflow-very-long-directory-name-for-testing-abcdef/nested/leaf";
		const pathText = (maxLength: number) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { maxLength, abbreviate: false, stripWorkPrefix: false } },
			}) ?? "";
		expect(pathText(10)).toContain("…");
		const widths = [200, 40, 20, 10, 4].map(maxLength => visibleWidth(pathText(maxLength)));
		for (let i = 1; i < widths.length; i++) expect(widths[i]).toBeLessThanOrEqual(widths[i - 1]!);
		expect(widths[3]).toBeLessThan(widths[0]!);
		expect(widths[4]).toBeGreaterThan(0);
	});

	it("keeps the head of the path when truncate is end", () => {
		const cwd = "/home/user/monorepo-root/packages/very-long-package-name/src/deeply/nested/leaf";
		const pathText = (truncate?: "start" | "end") =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { maxLength: 24, abbreviate: false, stripWorkPrefix: false, truncate } },
			}) ?? "";
		const head = pathText("end");
		expect(head).toBe("/home/user/monorepo-roo…");
		expect(head).not.toContain("leaf");
		// Cut in terminal cells, so wide path components stay within maxLength.
		const wide = segmentText("path", statusFacts({ cwd: "/home/user/项目仓库/包/源代码/叶子", home: "/home/user" }), {
			preset: "custom",
			segmentOptions: { path: { maxLength: 16, abbreviate: false, stripWorkPrefix: false, truncate: "end" } },
		});
		expect(wide).toEndWith("…");
		expect(visibleWidth(wide ?? "")).toBeLessThanOrEqual(16);
		const tail = pathText();
		expect(tail).toContain("leaf");
		expect(tail).not.toContain("monorepo-root");
		expect(pathText("start")).toBe(tail);
	});

	it("collapseDirs shortens every directory component to its first letter, fish-style", () => {
		const cwd = "/home/user/projects/saforem2/torchtitan";
		const pathText = (collapseDirs?: boolean) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { collapseDirs } },
			}) ?? "";
		expect(pathText(undefined)).toBe("~/projects/saforem2/torchtitan");
		expect(pathText(false)).toBe("~/projects/saforem2/torchtitan");
		expect(pathText(true)).toBe("~/p/s/torchtitan");
	});

	it("collapseDirs applies after the home shortening and before maxLength", () => {
		const cwd = "/home/user/projects/saforem2/torchtitan";
		expect(
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true } },
			}),
		).toBe("/h/u/p/s/torchtitan");
		expect(
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { collapseDirs: true, maxLength: 14 } },
			}),
		).toBe("…/s/torchtitan");
	});

	it("collapseDirs collapses repeated separators, dot segments and a bare leaf", () => {
		const pathText = (cwd: string) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true } },
			}) ?? "";
		expect(pathText("/")).toBe("/");
		expect(pathText("/leaf")).toBe("/leaf");
		expect(pathText("/home//user/projects")).toBe("/h/u/projects");
		expect(pathText("/home/user/.config/app")).toBe("/h/u/.c/app");
		expect(pathText("/home/user/.cache/app")).toBe("/h/u/.c/app");
		expect(pathText("/home/user/a/../torchtitan")).toBe("/h/u/a/../torchtitan");
		expect(pathText("/home/user/..cache/app")).toBe("/h/u/..c/app");
	});

	it("collapseDirs keeps backslashes as separators for Windows-shaped paths stripped of their root", () => {
		const pathText = (cwd: string, home = "/Users/me") =>
			segmentText("path", statusFacts({ cwd, home }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true, stripWorkPrefix: false } },
			}) ?? "";
		expect(pathText("C:\\repo\\packages\\leaf")).toBe("C:\\r\\p\\leaf");
		// Extended-length prefixes are normalized back to the server/share root.
		expect(pathText("\\\\?\\UNC\\server\\share\\nested\\leaf")).toBe("\\\\server\\share\\n\\leaf");
		expect(pathText("\\\\?\\C:\\Users\\sam\\projects\\leaf")).toBe("C:\\U\\s\\p\\leaf");
	});

	it("collapseDirs keeps UNC server and share intact", () => {
		const pathText = (cwd: string) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true, stripWorkPrefix: false } },
			}) ?? "";
		expect(pathText("\\\\server\\share\\nested\\leaf")).toBe("\\\\server\\share\\n\\leaf");
		expect(pathText("\\\\server\\share")).toBe("\\\\server\\share");
	});

	it("collapseDirs treats backslashes as filename characters on POSIX-shaped paths", () => {
		const pathText = (cwd: string) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true } },
			}) ?? "";
		expect(pathText("/srv/my\\repo")).toBe("/s/my\\repo");
	});

	it("collapseDirs does not treat `x:` as a drive letter on POSIX-shaped paths", () => {
		const pathText = (cwd: string) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: true, collapseDirs: true } },
			}) ?? "";
		expect(pathText("/home/user/repos/a:project")).toBe("a:project");
		expect(pathText("/home/user/repos/a:project/sub")).toBe("a/sub");
	});

	it("collapseDirs keeps a leading backslash in a POSIX leaf name", () => {
		const pathText = (cwd: string) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true } },
			}) ?? "";
		expect(pathText("/home/user/repos/\\leaf")).toBe("\\leaf");
	});

	it("collapseDirs keeps whole graphemes when a component starts with a non-BMP character", () => {
		const pathText = (cwd: string) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { abbreviate: false, collapseDirs: true } },
			}) ?? "";
		expect(pathText("/\u{1F680}projects/leaf")).toBe("/\u{1F680}/leaf");
		expect(pathText("/.\u{1F680}config/leaf")).toBe("/.\u{1F680}/leaf");
	});

	it("drops the model segment before the cwd path when both cannot fit", () => {
		const modelName = `MODEL_SHOULD_DROP_${"x".repeat(24)}`;
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["pi", "model", "path"],
			rightSegments: [],
			separator: "none",
			sessionAccent: false,
			transparent: true,
			segmentOptions: {
				model: { showThinkingLevel: false },
				path: { abbreviate: false, maxLength: 32, stripWorkPrefix: false },
			},
		};
		const facts = statusFacts({
			model: { id: modelName, name: modelName, thinking: false },
			cwd: "/tmp/root/cwdxyz",
			home: "/home/user",
		});
		expect(statusText(settings, facts, 160)).toContain(modelName);
		const narrow = statusText(settings, facts, 40);
		expect(narrow).toContain("xyz");
		expect(narrow).not.toContain("MODEL_SHOULD_DROP");
	});
});
