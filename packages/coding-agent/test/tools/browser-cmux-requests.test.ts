import { expect, it, spyOn } from "bun:test";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

const RECORDS = [
	{ id: 1, ts: 1, method: "GET", resourceType: "fetch", url: "https://example.test/api/users", status: 200 },
	{ id: 2, ts: 2, method: "GET", resourceType: "fetch", url: "https://example.test/static/app.js", status: 404 },
];

it("cmux tab.requests() reads a * filter as a URL glob and rejects an invalid status filter, as other backends do", async () => {
	const request = spyOn(CmuxSocketClient.prototype, "request").mockImplementation(
		async (_method: string, params?: Record<string, unknown>) => {
			const script = typeof params?.script === "string" ? params.script : "";
			return { value: script.includes("__ompCmuxResponses.records") ? RECORDS : true };
		},
	);
	try {
		const tab = new CmuxTab({
			client: new CmuxSocketClient({ socketPath: "/tmp/unused-cmux-requests.sock" }),
			surfaceId: "requests",
		});

		const matched = await tab.requests({ filter: "*/api/*" });
		expect(matched.map(record => record.url)).toEqual(["https://example.test/api/users"]);
		await expect(tab.requests({ status: "nope" })).rejects.toBeInstanceOf(ToolError);
	} finally {
		request.mockRestore();
	}
});
