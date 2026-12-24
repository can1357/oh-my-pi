import { describe, expect, it } from "bun:test";
import { cfgImagesUrlsBackends } from "@oh-my-pi/pi-coding-agent/blob-broker/settings";

describe("image URL defaults", () => {
	it("does not fall through to a public upload host", () => {
		expect(cfgImagesUrlsBackends.default).toEqual(["provider-files", "tailscale", "cloudflared"]);
		expect(cfgImagesUrlsBackends.default).not.toContain("litterbox");
	});
});
