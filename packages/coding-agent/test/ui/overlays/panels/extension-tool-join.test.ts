import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { LiveToolRecord } from "../../../../src/extensibility/inventory/inspector-model";
import { listLiveToolRecords } from "../../../../src/extensibility/inventory/live-tool-session";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import { ExtensionListModel } from "../../../../src/ui/overlays/panels/extension-list-model";
import { listRows } from "../../../../src/ui/styles/panels/extensions";

afterEach(() => {
	vi.restoreAllMocks();
});

function toolExt(file: string): Extension {
	const name = path.basename(file, ".ts");
	return {
		id: `tool:${name}`,
		kind: "tool",
		name,
		displayName: name,
		path: file,
		source: { provider: "native", providerName: "OMP", level: "project" },
		state: "active",
		raw: undefined,
	};
}

function skillExt(name: string): Extension {
	return {
		id: `skill:${name}`,
		kind: "skill",
		name,
		displayName: name,
		path: `/x/.omp/skills/${name}/SKILL.md`,
		source: { provider: "native", providerName: "OMP", level: "user" },
		state: "active",
		raw: undefined,
	};
}

describe("/extensions tool rows", () => {
	it("joins live tools by source file without re-resolving paths as the selection moves", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ext-tool-join-"));
		try {
			const toolsDir = path.join(root, "real", ".omp", "tools");
			fs.mkdirSync(toolsDir, { recursive: true });
			const linked = path.join(root, "linked");
			fs.symlinkSync(path.join(root, "real"), linked, "junction");
			const files = Array.from({ length: 6 }, (_, i) => path.join(toolsDir, `tool${i}.ts`));
			for (const file of files) fs.writeFileSync(file, "export default {};\n");
			// Each file registers three tools; the session reports them through the symlinked root.
			const live: LiveToolRecord[] = files.flatMap((file, i) =>
				["a", "b", "c"].map(suffix => ({
					name: `tool${i}_${suffix}`,
					source: "extension" as const,
					sourcePath: path.join(linked, ".omp", "tools", path.basename(file)),
				})),
			);
			const model = new ExtensionListModel(files.map(toolExt), {
				toolSource: {
					getLiveTool: name => live.find(tool => tool.name === name),
					listLiveTools: () => live,
				},
			});

			const first = model.pickerView();
			expect(first.items.map(item => item.detail)).toEqual(files.map(() => "3 tools · real"));

			const realpath = spyOn(fs, "realpathSync");
			for (let i = 0; i < files.length; i++) {
				model.key("down", undefined);
				model.pickerView();
			}
			expect(realpath).not.toHaveBeenCalled();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("draws a list frame with at most one live-tool listing and no description reads", () => {
		let listings = 0;
		let descriptionReads = 0;
		const session = {
			getAllToolInfos: () =>
				Array.from({ length: 20 }, (_, i) => ({ name: `live${i}`, sourceInfo: { source: "builtin" } })),
			getToolByName: (name: string) => ({
				name,
				get description() {
					descriptionReads++;
					return "rendered on every read";
				},
			}),
		};
		const toolSource = {
			getLiveTool: () => undefined,
			listLiveTools: () => {
				listings++;
				return listLiveToolRecords(session);
			},
		};
		const skills = Array.from({ length: 40 }, (_, i) => skillExt(`skill${i}`));
		const theme = currentTheme();

		// No tool row on screen: nothing to join, so the session is not asked.
		listRows(new ExtensionListModel(skills, { toolSource }, 30), 120, theme);
		expect(listings).toBe(0);

		// Tool rows on screen: one listing for the whole frame, descriptions left unread.
		const tools = Array.from({ length: 5 }, (_, i) => toolExt(`/x/.omp/tools/tool${i}.ts`));
		listRows(new ExtensionListModel([...tools, ...skills.slice(0, 20)], { toolSource }, 30), 120, theme);
		expect(listings).toBe(1);
		expect(descriptionReads).toBe(0);
	});
});
