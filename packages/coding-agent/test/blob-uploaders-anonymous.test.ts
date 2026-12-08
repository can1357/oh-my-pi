import { describe, expect, it } from "bun:test";
import type { BlobUploadRequest } from "../src/blob-broker/publication";
import type { DestinationRuntimeConfig, FetchImpl } from "../src/blob-broker/uploader-runtime";
import { createAnonymousUploader } from "../src/blob-broker/uploaders-anonymous";
import { createDiscordUploader } from "../src/blob-broker/uploaders-discord";
import type { BlobDestinationId } from "../src/blob-broker/destinations";
import { expectExpiry, formBody, requiredUploader } from "./helpers/ucodingagen8";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const request: BlobUploadRequest = {
	bytes: new Uint8Array([0x62, 0x6c, 0x6f, 0x62]),
	mimeType: "image/png",
	extension: "png",
	filename: "captures/pixel.png",
};

function config(
	fetch: FetchImpl,
	options: DestinationRuntimeConfig["options"] = {},
	credentials: DestinationRuntimeConfig["credentials"] = {},
): DestinationRuntimeConfig {
	return { options, credentials, fetch };
}

async function expectMultipart(
	init: RequestInit | undefined,
	keys: readonly string[],
	fileField: string,
): Promise<FormData> {
	expect(init?.method).toBe("POST");
	const form = formBody(init);
	expect(Array.from(form.keys())).toEqual([...keys]);
	const upload = form.get(fileField);
	expect(upload).toBeInstanceOf(File);
	const file = upload as File;
	expect(file.name).toBe("pixel.png");
	expect(file.type).toBe("image/png");
	expect(await file.text()).toBe("blob");
	return form;
}

interface UploadCase {
	destination: BlobDestinationId;
	endpoint: string;
	file: string;
	fields?: Record<string, string>;
	options?: DestinationRuntimeConfig["options"];
	credentials?: DestinationRuntimeConfig["credentials"];
	response: () => Response;
	url: string;
	remoteId: string;
	deletion?: { url: string; body: string };
	ttl?: number;
}

const cases: UploadCase[] = [
	{
		destination: "catbox",
		endpoint: "https://catbox.moe/user/api.php",
		file: "fileToUpload",
		fields: { reqtype: "fileupload", userhash: "cat-user-hash" },
		credentials: { userHash: "cat-user-hash" },
		response: () => new Response("https://files.catbox.moe/cat-file.png\n"),
		url: "https://files.catbox.moe/cat-file.png",
		remoteId: "cat-file.png",
		deletion: {
			url: "https://catbox.moe/user/api.php",
			body: "reqtype=deletefiles&userhash=cat-user-hash&files=cat-file.png",
		},
	},
	{
		destination: "litterbox",
		endpoint: "https://litterbox.catbox.moe/resources/internals/api.php",
		file: "fileToUpload",
		fields: { reqtype: "fileupload", time: "72h" },
		options: { ttl: "72h" },
		ttl: 72 * HOUR_MS,
		response: () => new Response("https://litter.catbox.moe/litter-file.png"),
		url: "https://litter.catbox.moe/litter-file.png",
		remoteId: "litter-file.png",
	},
	{
		destination: "0x0",
		endpoint: "https://0x0.st",
		file: "file",
		response: () => new Response("https://0x0.st/zero-file.png\n", { headers: { "X-Token": "delete-token" } }),
		url: "https://0x0.st/zero-file.png",
		remoteId: "zero-file.png",
		deletion: { url: "https://0x0.st/zero-file.png", body: "token=delete-token&delete=" },
	},
	{
		destination: "uguu",
		endpoint: "https://uguu.se/upload?output=text",
		file: "files[]",
		ttl: 3 * HOUR_MS,
		response: () => new Response("https://uguu.se/files/uguu-file.png\n"),
		url: "https://uguu.se/files/uguu-file.png",
		remoteId: "uguu-file.png",
	},
	{
		destination: "tmpfiles",
		endpoint: "https://tmpfiles.org/api/v1/upload",
		file: "file",
		fields: { expire: "5400" },
		options: { ttl: "90m" },
		ttl: 90 * 60 * 1_000,
		response: () => Response.json({ data: { url: "https://tmpfiles.org/receipt-id/tmp-file.png" } }),
		url: "https://tmpfiles.org/dl/receipt-id/tmp-file.png",
		remoteId: "receipt-id",
	},
	{
		destination: "pomf",
		endpoint: "https://pomf.example.test/api/upload",
		file: "upload",
		options: {
			uploadUrl: "https://pomf.example.test/api/upload",
			fileField: "upload",
			urlPath: "result.uploads.0.direct",
			resultBaseUrl: "https://cdn.example.test/public",
		},
		response: () => Response.json({ result: { uploads: [{ direct: "assets/pomf-file.png" }] } }),
		url: "https://cdn.example.test/public/assets/pomf-file.png",
		remoteId: "pomf-file.png",
	},
];

it.each(cases)("$destination uploads the provider-specific form and publishes the direct URL", async scenario => {
	let calls = 0;
	const fields = Object.entries(scenario.fields ?? {});
	const uploader = requiredUploader(
		createAnonymousUploader(
			scenario.destination,
			config(
				async (input, init) => {
					calls++;
					expect(String(input)).toBe(scenario.endpoint);
					const form = await expectMultipart(init, [...fields.map(([key]) => key), scenario.file], scenario.file);
					for (const [key, value] of fields) expect(form.get(key)).toBe(value);
					return scenario.response();
				},
				scenario.options,
				scenario.credentials,
			),
		),
	);
	const before = Date.now();
	const publication = await uploader.upload(request);
	expect(calls).toBe(1);
	expect(publication).toMatchObject({
		url: scenario.url,
		remoteId: scenario.remoteId,
		destination: scenario.destination,
		bytes: request.bytes.byteLength,
	});
	expect(publication.delete).toEqual(
		scenario.deletion && {
			...scenario.deletion,
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
		},
	);
	if (scenario.ttl !== undefined) expectExpiry(publication.expiresAt, before, scenario.ttl);
	else if (scenario.destination === "0x0") {
		expect(publication.expiresAt).toBeGreaterThan(before + 364 * DAY_MS);
		expect(publication.expiresAt).toBeLessThan(Date.now() + 366 * DAY_MS);
	}
});

describe("Discord blob uploader factory", () => {
	it("waits for the threaded upload response and returns the matching message delete request", async () => {
		let calls = 0;
		const attachmentUrl = "https://cdn.discordapp.com/attachments/channel/message/pixel.png?ex=65f00000&is=65dd8e80";
		const uploader = createDiscordUploader(
			"discord",
			config(
				async (input, init) => {
					calls++;
					expect(String(input)).toBe(
						"https://discord.com/api/v10/webhooks/123456789012345678/webhook-token?wait=true&thread_id=987654321098765432",
					);
					const form = await expectMultipart(init, ["payload_json", "files[0]"], "files[0]");
					expect(JSON.parse(String(form.get("payload_json")))).toEqual({
						attachments: [{ id: 0, filename: "pixel.png" }],
						content: "uploaded from test",
					});
					return Response.json({
						id: "112233445566778899",
						attachments: [{ url: attachmentUrl }],
					});
				},
				{ content: "uploaded from test", threadId: "987654321098765432" },
				{ webhookUrl: "https://discord.com/api/webhooks/123456789012345678/webhook-token" },
			),
		);
		if (!uploader) throw new Error("Expected a Discord uploader");

		const publication = await uploader.upload(request);

		expect(calls).toBe(1);
		expect(publication).toEqual({
			url: attachmentUrl,
			destination: "discord",
			bytes: 4,
			expiresAt: 0x65f00000 * 1_000,
			remoteId: "112233445566778899",
			delete: {
				method: "DELETE",
				url: "https://discord.com/api/v10/webhooks/123456789012345678/webhook-token/messages/112233445566778899?thread_id=987654321098765432",
			},
		});
	});
});
