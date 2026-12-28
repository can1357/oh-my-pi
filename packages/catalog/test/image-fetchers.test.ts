import { expect, it } from "bun:test";
import { identifyImageFetcher } from "@oh-my-pi/pi-catalog/wire/image-fetchers";

const openai = "OpenAI File Downloader";
const openaiHeaders = { "User-Agent": openai, "OpenAI-Internal-Smokescreener": "responses-role" };
const xai =
	"XaiImageApiFetch/1.0 (Linux; x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/58.0.3029.110 Safari/537.3";

// Captured user agents, retaining only the relevant proprietary and generic markers.
it.each([
	[openaiHeaders, "openai-file-downloader", true],
	[new Headers(openaiHeaders), "openai-file-downloader", true],
	[{ "user-agent": openai }, "openai-file-downloader", false],
	[{ "user-agent": xai, "x-xaifetchid": "003ed28b-1a14-9398-b4ba-56462fbba471" }, "xai-image-api-fetch", true],
	[{ "user-agent": "XaiImageApiFetch/2.31 (Linux; aarch64) AppleWebKit/537.36" }, "xai-image-api-fetch", false],
	[
		{ "user-agent": "Claude-User", traceparent: "00-bee62ec7b00767173446521509c98a47-1f40bc3cef582b42-01" },
		"anthropic-claude-user",
		false,
	],
	[
		{
			"user-agent":
				"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +claude-user@anthropic.com)",
		},
		"anthropic-claude-user-preview",
		false,
	],
	[{ "user-agent": "Google" }, "google", false],
] as const)("attributes %p to %s without relying on generic or absent markers", (headers, id, corroborated) => {
	expect(identifyImageFetcher(headers)).toMatchObject({ id, corroborated });
});

it.each(["XaiImageApiFetch", "curl/8.7.1", "", undefined])(
	"does not attribute an unrecognized or missing agent %p",
	agent => {
		expect(identifyImageFetcher(agent === undefined ? { accept: "*/*" } : { "user-agent": agent })).toBeNull();
	},
);
