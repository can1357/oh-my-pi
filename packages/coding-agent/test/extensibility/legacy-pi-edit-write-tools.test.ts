import { expect, it } from "bun:test";
import * as shim from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";

// Issue #7094: pi extensions import the edit/write tool factories from the legacy package root.
it.each([
	["edit", shim.createEditTool],
	["write", shim.createWriteTool],
] as const)("builds the %s tool and rejects the unsupported operations seam", (name, create) => {
	const tool = create(process.cwd());
	expect(tool.name).toBe(name);
	expect(typeof tool.execute).toBe("function");
	expect(() => create(process.cwd(), { operations: {} as never })).toThrow(/operations is not supported/);
});
