import { describe, expect, it } from "bun:test";
import {
	describeWithheldPage,
	detachedToPage,
	withheldPage,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/withheld";

const FOREIGN = "Cannot access a chrome-extension:// URL of different extension";

describe("what keeps omp out of a relay tab", () => {
	it("tells Chrome's PDF viewer from another extension's frame by the refusal and the URL", () => {
		expect(withheldPage("https://bank.example/statement.pdf?sig=abc", FOREIGN)?.kind).toBe("pdf");
		expect(withheldPage("blob:https://bank.example/5e1f", FOREIGN)?.kind).toBe("pdf");
		expect(withheldPage("https://mail.example/inbox", FOREIGN)?.kind).toBe("frame");
		expect(withheldPage("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html", undefined)?.kind).toBe(
			"pdf",
		);
		expect(withheldPage("chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html")?.kind).toBe("extension");
		expect(withheldPage("chrome://settings/")?.kind).toBe("browser");
	});

	it("does not hold a tab Chrome refused for a reason navigating cannot lift", () => {
		expect(withheldPage("https://mail.example/", "Another debugger is already attached to the tab with id: 1.")).toBe(
			undefined,
		);
		expect(withheldPage("https://mail.example/")).toBe(undefined);
	});

	it("names the page a detach went to only when its URL says what it is", () => {
		expect(detachedToPage("https://bank.example/files/statement.PDF")?.kind).toBe("pdf");
		expect(detachedToPage("https://mail.example/inbox")).toBe(undefined);
		expect(detachedToPage(undefined)).toBe(undefined);
	});

	it("leaves tokens out of the URL it reports", () => {
		const page = { kind: "pdf" as const, url: "https://user:pw@bank.example/statement.pdf?sig=secret#page=2" };
		expect(describeWithheldPage(page)).toBe("Chrome's PDF viewer at https://bank.example/statement.pdf");
		expect(describeWithheldPage({ kind: "pdf", url: "blob:https://bank.example/5e1f" })).toBe("Chrome's PDF viewer");
	});
});
