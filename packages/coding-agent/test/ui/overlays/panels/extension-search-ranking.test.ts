import { describe, expect, it } from "bun:test";
import type { Extension, ExtensionKind } from "../../../../src/extensibility/inventory/types";
import { ExtensionListModel } from "../../../../src/ui/overlays/panels/extension-list-model";

function ext(kind: ExtensionKind, name: string, description: string): Extension {
	return {
		id: `${kind}:${name}`,
		kind,
		name,
		displayName: name,
		description,
		path: `/proj/.omp/${kind}s/${name}`,
		source: { provider: "native", providerName: "OMP", level: "project" },
		state: "active",
		raw: undefined,
	};
}

function createModel(): ExtensionListModel {
	return new ExtensionListModel([
		ext("tool", "bash-helper", "Run shell snippets"),
		// "apk" matches only as the initials of "access passwords ... keyring".
		ext("skill", "1password-cli-linux-integration", "Access passwords from the keyring"),
		ext("skill", "android-apk-device-smoke", "Smoke test on a device"),
		ext("skill", "apk-blackbox-spec", "Write a blackbox spec"),
	]);
}

function rowNames(model: ExtensionListModel): string[] {
	return model.rows.map(row => (row.type === "extension" ? row.item.name : row.type));
}

function type(model: ExtensionListModel, text: string): void {
	for (const char of text) model.key(char, char);
}

describe("/extensions search", () => {
	it("lists the best matches first and selects the top one", () => {
		const model = createModel();
		type(model, "apk");

		expect(rowNames(model)).toEqual([
			"apk-blackbox-spec",
			"android-apk-device-smoke",
			"1password-cli-linux-integration",
		]);
		expect(model.selectedExtension()?.name).toBe("apk-blackbox-spec");
	});

	it("keeps the grouped input order when the query is empty", () => {
		const model = createModel();
		type(model, "apk");
		for (let i = 0; i < 3; i++) model.key("backspace", undefined);

		expect(rowNames(model)).toEqual([
			"kind-header",
			"1password-cli-linux-integration",
			"android-apk-device-smoke",
			"apk-blackbox-spec",
			"kind-header",
			"bash-helper",
		]);
	});
});
