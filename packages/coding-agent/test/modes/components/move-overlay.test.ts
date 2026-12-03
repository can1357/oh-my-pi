import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { MoveOverlayResult } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/move-overlay";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Settings } from "../../../src/config/settings";
import { extensionOverlay } from "../../../src/modes/controllers/extension-ui-blocks";
import {
	moveDirectorySource,
	resolveExistingDirectory,
	resolveMovePath,
} from "../../../src/modes/move-directory-source";
import { singleNode } from "../../../src/ui/extensions/render-output";
import { MoveOverlay } from "../../../src/ui/overlays/panels/move-overlay";
import { nativeShell } from "../../helpers/native-shell";
import { mountOverlay } from "../../helpers/overlay-terminal";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

it.each([
	["~", path.join(os.homedir())],
	["~/foo", path.join(os.homedir(), "foo")],
	["foo/bar", path.resolve("/parent", "foo/bar")],
	["/abs/path", path.normalize("/abs/path")],
])("resolveMovePath(%p) expands ~, resolves against cwd and normalizes", (input, expected) => {
	expect(resolveMovePath(input, "/parent")).toBe(expected);
});

let tmp: string;
beforeAll(async () => {
	await Settings.init({ inMemory: true });
});
beforeEach(async () => {
	tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-overlay-"));
	for (const dir of ["alpha", "beta", ".hidden"]) fs.mkdirSync(path.join(tmp, dir));
	fs.writeFileSync(path.join(tmp, "file.txt"), "x");
});
afterEach(async () => {
	await fsp.rm(tmp, { recursive: true, force: true });
});

it("resolveExistingDirectory resolves only existing directories", () => {
	expect(resolveExistingDirectory(path.join(tmp, "alpha"), "/anywhere")).toBe(path.join(tmp, "alpha"));
	expect(resolveExistingDirectory(path.join(tmp, "nope"), "/anywhere")).toBeNull();
	expect(resolveExistingDirectory(path.join(tmp, "file.txt"), "/anywhere")).toBeNull();
});

/** Drive the move overlay over `cwd` (`type:`-prefixed steps are typed, `paste:` pasted, the rest pressed). */
function drive(cwd: string, ...steps: string[]) {
	let result = "pending" as MoveOverlayResult | undefined | "pending";
	const term = mountOverlay(() => MoveOverlay({ cwd, source: moveDirectorySource, onDone: r => (result = r) }), {
		columns: 80,
		focusKind: "col",
	});
	try {
		for (const step of steps) {
			if (step.startsWith("type:")) term.type(step.slice(5));
			else if (step.startsWith("paste:")) term.paste(step.slice(6));
			else term.press(step);
		}
		term.render();
		return { text: term.screen().join("\n"), result };
	} finally {
		term.dispose();
	}
}

const screen = (term: TestTerminal): string => {
	term.render();
	return term.screen().join("\n");
};

describe("resolveMovePath", () => {
	it("expands ~ to homedir", () => {
		expect(resolveMovePath("~", "/anywhere")).toBe(os.homedir());
	});
	it("expands ~/sub to homedir/sub", () => {
		expect(resolveMovePath("~/foo", "/anywhere")).toBe(path.join(os.homedir(), "foo"));
	});
	it("keeps a literal backslash path cwd-relative on POSIX", () => {
		// `~\scratch` is a literal filename on POSIX, not a home reference:
		// the scoped tilde helper must not treat the backslash as a separator.
		const expected =
			process.platform === "win32"
				? path.resolve("C:\\work", "~\\scratch")
				: path.resolve("/anywhere", "~\\scratch");
		expect(resolveMovePath("~\\scratch", process.platform === "win32" ? "C:\\work" : "/anywhere")).toBe(expected);
	});
	it("resolves relative paths against cwd", () => {
		expect(resolveMovePath("foo/bar", "/parent")).toBe(path.resolve("/parent", "foo/bar"));
	});
	it("passes absolute paths through (normalized)", () => {
		expect(resolveMovePath("/abs/path", "/anywhere")).toBe(path.normalize("/abs/path"));
	});
});

describe("resolveExistingDirectory", () => {
	let tmp: string;

	beforeEach(async () => {
		tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-resolve-"));
	});
	afterEach(async () => {
		await fsp.rm(tmp, { recursive: true, force: true });
	});

	it("returns the resolved path for an existing directory", () => {
		const sub = path.join(tmp, "sub");
		fs.mkdirSync(sub);
		expect(resolveExistingDirectory(sub, "/anywhere")).toBe(path.resolve(sub));
	});
	it("returns null for a non-existent path", () => {
		expect(resolveExistingDirectory(path.join(tmp, "nope"), "/anywhere")).toBeNull();
	});
	it("returns null for a file (not a directory)", () => {
		const file = path.join(tmp, "file.txt");
		fs.writeFileSync(file, "x");
		expect(resolveExistingDirectory(file, "/anywhere")).toBeNull();
	});
});

describe("MoveOverlay", () => {
	it("routes native selection, buttons and activation inside the mounted /move extension layer", async () => {
		await using ui = await nativeShell();
		const results: (MoveOverlayResult | undefined)[] = [];
		const show = () =>
			ui.shell.overlays.show(
				() =>
					extensionOverlay(
						singleNode(MoveOverlay({ cwd: tmp, source: moveDirectorySource, onDone: r => results.push(r) })),
						false,
						true,
					),
				{ focus: root => root.children()[0]! },
			);
		const first = show();
		const list = ui.node("list", "results");
		const beta = list.c[1]!;
		ui.send({ ev: "select", sf: ui.sf, id: list.id, item: beta });
		expect(ui.node("list", "results").p.selected).toBe(beta);
		expect(results).toEqual([]);
		ui.click("button", "accept");
		expect(ui.node("input").p.text).toBe(path.join(tmp, "beta"));
		ui.click("button", "confirm");
		expect(results).toEqual([{ directory: path.join(tmp, "beta") }]);
		first.close();

		show();
		ui.send({ ev: "edit", sf: ui.sf, id: ui.node("input").id, from: 0, to: 0, text: "alp", cursor: 3, len: 0 });
		expect(ui.node("input").p.text).toBe("alp");
		const filtered = ui.node("list", "results");
		ui.send({ ev: "activate", sf: ui.sf, id: filtered.id, item: filtered.c[0]! });
		expect(results[1]).toEqual({ directory: path.join(tmp, "alpha") });
	});

	it.each([
		// Empty input lists child directories, excluding hidden ones and files.
		[[], ["alpha/", "beta/"], [".hidden/", "file.txt"]],
		[["type:al"], ["alpha/"], ["beta/"]],
		[["type:."], [".hidden/"], []],
	])("lists matching directories after %p", (steps, shown, hidden) => {
		const { text } = drive(tmp, ...steps);
		for (const name of shown) expect(text).toContain(name);
		for (const name of hidden) expect(text).not.toContain(name);
	});

	it.each([
		["Escape cancels", ["escape"], undefined],
		// Results sort alphabetically, so "alpha/" is highlighted first.
		["Enter takes the highlighted directory", ["enter"], path.join("{tmp}", "alpha")],
		["Tab accepts the highlighted suggestion into the input", ["tab", "enter"], path.join("{tmp}", "alpha")],
		["Enter takes the typed path when nothing matches", ["type:zz", "enter"], "zz"],
		["a bracketed paste keeps multi-byte input but drops controls", ["paste:new\nø", "enter"], "newø"],
	])("%s", (_, steps, directory) => {
		expect(drive(tmp, ...steps).result).toEqual(
			directory === undefined ? undefined : { directory: directory.replace("{tmp}", tmp) },
		);
	});

	it("does not stat every directory entry per keystroke", () => {
		// Regression: entries are classified via `Dirent`; only symlinks fall back to `statSync`.
		for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(tmp, `f_${i}.txt`), "x");
		for (let i = 0; i < 10; i++) fs.mkdirSync(path.join(tmp, `sub_${i}`));
		const statSpy = spyOn(fs, "statSync");
		try {
			const term = mountOverlay(() => MoveOverlay({ cwd: tmp, source: moveDirectorySource, onDone: () => {} }), {
				columns: 80,
				focusKind: "col",
			});
			statSpy.mockClear();
			term.type("sub");
			term.dispose();
			// At most the `resolveExistingDirectory` probe on the typed prefix, once per keystroke.
			expect(statSpy.mock.calls.length).toBeLessThanOrEqual(3);
		} finally {
			statSpy.mockRestore();
		}
	});

	it("classifies unknown-type Dirents via statSync fallback", () => {
		// Regression: NFS/FUSE/older SMB report UV_DIRENT_UNKNOWN, whose type predicates are all false.
		const no = () => false;
		const predicates = [
			"isDirectory",
			"isFile",
			"isSymbolicLink",
			"isBlockDevice",
			"isCharacterDevice",
			"isFIFO",
			"isSocket",
		];
		const unknown = (name: string) =>
			({ name, ...Object.fromEntries(predicates.map(predicate => [predicate, no])) }) as fs.Dirent;
		const readdirSpy = spyOn(fs, "readdirSync").mockReturnValue([unknown("alpha"), unknown("file.txt")] as never);
		try {
			const { text } = drive(tmp);
			expect(text).toContain("alpha/");
			expect(text).not.toContain("file.txt");
		} finally {
			readdirSpy.mockRestore();
		}
	});
});
