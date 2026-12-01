import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LiveToolRecord } from "../../../../src/extensibility/inventory/inspector-model";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import { ExtensionListModel } from "../../../../src/ui/overlays/panels/extension-list-model";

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
});
