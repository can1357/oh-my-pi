import { expect, it, mock } from "bun:test";
import { captureFetch, loginWith } from "./helpers/uai9";

const device = "https://api.kilo.ai/api/device-auth/codes";
const verificationUrl = "https://kilo.ai/verify";

it.each([
	[200, 200],
	[200, 403],
	[429, undefined],
] as const)("handles Kilo start HTTP %s and poll HTTP %s", async (start, poll) => {
	const onAuth = mock(() => {});
	const { fetch, requests } = captureFetch(({ url }) => {
		if (url === device)
			return start === 429
				? new Response(null, { status: start })
				: Response.json({ code: "ABC123", verificationUrl, expiresIn: 300 });
		if (url === `${device}/ABC123` && poll !== undefined)
			return poll === 200
				? Response.json({ status: "approved", token: "kilo-access-token" })
				: new Response(null, { status: poll });
		throw new Error(`Unexpected Kilo request: ${url}`);
	});
	const result = loginWith("kilo", { onAuth, fetch });
	if (start === 429) {
		await expect(result).rejects.toThrow("Too many pending authorization requests. Please try again later.");
		expect(onAuth).not.toHaveBeenCalled();
	} else {
		if (poll === 403) await expect(result).rejects.toThrow("Authorization was denied");
		else {
			const credential = await result;
			if (typeof credential === "string") throw new Error("Expected Kilo OAuth credentials");
			expect(credential).toMatchObject({ access: "kilo-access-token", refresh: "" });
			expect(credential.expires).toBeGreaterThan(Date.now());
		}
		expect(onAuth).toHaveBeenCalledWith({ url: verificationUrl, instructions: "Enter code: ABC123" });
	}
	expect(requests[0]?.method).toBe("POST");
	expect(requests.map(request => request.url)).toEqual(poll === undefined ? [device] : [device, `${device}/ABC123`]);
});
