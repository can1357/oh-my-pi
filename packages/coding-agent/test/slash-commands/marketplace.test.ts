import { describe, expect, test } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

const CATALOG_ERROR = "Marketplace catalog not found at /gone/marketplace.json. Try: /marketplace update mymkt";

describe("/marketplace interactive selector failures", () => {
	// A selector that fails to load (e.g. a deleted marketplace catalog) must surface as a status
	// line; an unhandled rejection here exits the interactive session.
	test.each(["/marketplace", "/marketplace uninstall"])("%s reports a failing selector as a status", async input => {
		const h = tuiSlash({
			sessionManager: { getCwd: () => "/tmp" },
			showPluginSelector: () => Promise.reject(new Error(CATALOG_ERROR)),
		});
		await h.run(input);
		expect(h.showStatus.mock.calls).toEqual([[`Marketplace error: ${CATALOG_ERROR}`]]);
	});
});
