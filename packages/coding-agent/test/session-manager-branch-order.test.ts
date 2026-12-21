// Regression: a duplicated `branch.reverse()` once returned branches leaf→root, so getLastModelChangeRole()
// (which scans from the end) picked the OLDEST role and broke role cycling and model restore.
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

function managerWithChanges(...roles: string[]) {
	const manager = SessionManager.inMemory();
	const ids = roles.map((role, i) => manager.appendModelChange(`m/${i}`, role));
	return { manager, ids };
}

describe("SessionManager branch ordering", () => {
	it("getBranch() returns entries root→leaf with each parent preceding its child", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const branch = manager.getBranch();
		expect(branch.map(entry => entry.id).slice(-2)).toEqual(ids);
		for (let i = 1; i < branch.length; i++) expect(branch[i].parentId).toBe(branch[i - 1].id);
	});

	it("getLastModelChangeRole() returns the newest model_change role on the branch", () => {
		const { manager } = managerWithChanges("default", "slow");
		expect(manager.getLastModelChangeRole()).toBe("slow");
		// A role distinct from both earlier ones keeps the check asymmetric under a reversed branch.
		manager.appendModelChange("m/2", "smol");
		expect(manager.getLastModelChangeRole()).toBe("smol");
	});

	it("miss-path results do not alias the branch cache", () => {
		const { manager } = managerWithChanges("default", "slow");
		const first = manager.getBranch();
		const ids = first.map(entry => entry.id);
		first.reverse();
		first.splice(0, 1);
		expect(manager.getBranch().map(entry => entry.id)).toEqual(ids);
	});

	it("stops a corrupt cyclic parent chain at the first repeated id", () => {
		const { manager, ids } = managerWithChanges("default", "slow", "smol");
		const leaf = ids[1];
		const leafEntry = manager.getBranch().find(entry => entry.id === leaf)!;
		const savedParent = leafEntry.parentId;
		leafEntry.parentId = leaf;
		try {
			expect(manager.getBranch(leaf).map(entry => entry.id)).toEqual([leaf]);
		} finally {
			leafEntry.parentId = savedParent;
		}
	});

	it("an append that keeps the current leaf leaves an issued branch view unchanged", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const view = manager.getBranchView();
		const viewIds = view.map(entry => entry.id);
		manager.appendMessageToBranch({ role: "user", content: "background", timestamp: 0 }, ids[1]);

		expect(manager.getBranch().map(entry => entry.id)).toEqual(viewIds);
		expect(view.map(entry => entry.id)).toEqual(viewIds);
	});
});
