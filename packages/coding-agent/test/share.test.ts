import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import type { SessionData } from "../src/export/html";
import {
	buildShareSnapshot,
	normalizeShareServerUrl,
	SERVER_MAX_SEALED_BYTES,
	sealToFit,
	shareSession,
} from "../src/export/share";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import type { SessionEntry, SessionHeader } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { SqlSessionStorage } from "../src/session/sql-session-storage";

const IV_LENGTH = 12;
const TEST_MAX_SEALED_BYTES = 4_000;
const CLI_ENTRY = path.join(import.meta.dir, "..", "src", "cli.ts");

async function makeKey(): Promise<CryptoKey> {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Mirror of share-loader.js: AES-GCM open + gunzip + parse. */
async function open(key: CryptoKey, sealed: Uint8Array<ArrayBuffer>): Promise<SessionData> {
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: sealed.subarray(0, IV_LENGTH) },
		key,
		sealed.subarray(IV_LENGTH),
	);
	return JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(plain))));
}

const timestamp = "2026-06-12T00:00:00.000Z";

function entry(id: string, fields: object, parentId: string | null = null): SessionEntry {
	return { id, parentId, timestamp, ...fields } as SessionEntry;
}

function message(id: string, payload: object, parentId: string | null = null): SessionEntry {
	return entry(id, { type: "message", message: { timestamp: 1, ...payload } }, parentId);
}

function messageEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return message(id, { role: "user", content: [{ type: "text", text }] }, parentId);
}

function sessionData(entries: SessionEntry[], leafId: string, header: Partial<SessionHeader> = {}): SessionData {
	return { header: { type: "session", version: 3, id: "t", timestamp, cwd: "/tmp", ...header }, entries, leafId };
}

function manager(data: SessionData): SessionManager {
	return {
		getHeader: () => data.header,
		getEntries: () => data.entries,
		getLeafId: () => data.leafId,
	} as SessionManager;
}

function snapshot(entries: SessionEntry[], obfuscator?: SecretObfuscator, header?: Partial<SessionHeader>): string {
	const data = sessionData(entries, entries.at(-1)!.id, header);
	return JSON.stringify(buildShareSnapshot(manager(data), { obfuscator }));
}

function plain(content: string, friendlyName?: string) {
	return { type: "plain" as const, content, friendlyName };
}

function redactor(secret: string): SecretObfuscator {
	return new SecretObfuscator([plain(secret)]);
}

function bashMessage(fields: object, parentId: string | null = null): SessionEntry {
	return message(
		"bash",
		{
			role: "bashExecution",
			command: "cat token.txt",
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			...fields,
		},
		parentId,
	);
}

function assistant(content: object[], fields: object = {}): SessionEntry {
	return message("a1", {
		role: "assistant",
		api: "openai-completions",
		provider: "openrouter",
		model: "google/gemini-3-pro-preview",
		stopReason: "toolUse",
		content,
		...fields,
	});
}

function titleChange(title: string, previousTitle: string, trigger: string): SessionEntry {
	return entry("title-1", { type: "title_change", source: "user", title, previousTitle, trigger });
}

/** Incompressible filler so gzip cannot absorb the payload. */
function randomHex(words: number): string {
	return Array.from(crypto.getRandomValues(new Uint32Array(words)), v => v.toString(16)).join("");
}

describe("sealToFit", () => {
	test("round-trips losslessly when under budget", async () => {
		const key = await makeKey();
		const data = sessionData([messageEntry("e1", null, "hello"), messageEntry("e2", "e1", "world")], "e2");

		const { sealed, truncated } = await sealToFit(key, data, SERVER_MAX_SEALED_BYTES);

		expect(truncated).toBe(false);
		expect(await open(key, sealed)).toEqual(data);
	});

	test("trims oversized text into budget without dropping entries", async () => {
		const key = await makeKey();
		const data = sessionData(
			[messageEntry("e1", null, "keep me"), messageEntry("e2", "e1", randomHex(10_000))],
			"e2",
		);

		const { sealed, truncated } = await sealToFit(key, data, TEST_MAX_SEALED_BYTES);

		expect(truncated).toBe(true);
		expect(sealed.byteLength).toBeLessThanOrEqual(TEST_MAX_SEALED_BYTES);
		const opened = await open(key, sealed);
		expect(opened.entries).toHaveLength(2);
		expect(opened.leafId).toBe("e2");
		expect(JSON.stringify(opened)).toContain("keep me");
		expect(JSON.stringify(opened)).toContain("…[truncated for share]");
	});

	test("replaces large inline images with placeholders before trimming text", async () => {
		const key = await makeKey();
		const image = message("img", {
			role: "user",
			content: [
				{ type: "text", text: "see screenshot" },
				{ type: "image", data: randomHex(2_000), mimeType: "image/png" },
			],
		});
		const data = sessionData([image], "img");

		const { sealed, truncated } = await sealToFit(key, data, TEST_MAX_SEALED_BYTES);

		expect(truncated).toBe(true);
		const flat = JSON.stringify(await open(key, sealed));
		expect(flat).toContain("[image omitted from share]");
		expect(flat).toContain("see screenshot");
	});
});

describe("buildShareSnapshot", () => {
	test("redacts text, header paths, bookmark labels and file mentions without editing the source", () => {
		const secret = "shareleak-ABCDE";
		const entries = [
			entry("bookmark", { type: "label", targetId: "file", label: `bookmark ${secret}` }),
			message("file", { role: "fileMention", files: [{ path: `/home/${secret}/.env`, content: `KEY=${secret}` }] }),
			messageEntry("user", "file", `the token is ${secret}, keep safe`),
		];
		const header = { cwd: `/home/${secret}/proj`, previousSessionFiles: [`/home/${secret}/old/session.jsonl`] };
		const source = JSON.stringify({ entries, header });
		const flat = snapshot(entries, redactor(secret), header);
		expect(flat).not.toContain(secret);
		expect(flat).toContain("/.env");
		expect(flat).toContain("the token is");
		expect(JSON.stringify({ entries, header })).toBe(source);
		expect(snapshot(entries, undefined, header)).toContain(secret);
	});

	test("drops revival-only work-pool yield items from a subagent's session_init", () => {
		const init = entry("si", {
			type: "session_init",
			systemPrompt: ["base"],
			task: "work",
			tools: ["yield"],
			workPoolYieldItems: [{ id: "pool-revival-only", index: 0 }],
		});
		expect(snapshot([init], redactor("unrelated-secret"))).not.toContain("workPoolYieldItems");
		expect(init).toHaveProperty("workPoolYieldItems");
	});

	test("redacts tool calls, errors, and bash metadata and drops opaque provider replay", () => {
		const secret = "asst-secret-ABCDE";
		const entries = [
			assistant(
				[
					{ type: "text", text: `answer ${secret}` },
					{
						type: "toolCall",
						id: "c1",
						name: "read",
						arguments: { path: `/x/${secret}` },
						intent: `intent ${secret}`,
						rawBlock: `raw ${secret}`,
					},
					{
						type: "anthropicServerTool",
						block: {
							type: "server_tool_use",
							id: "srvtoolu_1",
							name: "web_search",
							input: { query: `find ${secret}` },
						},
					},
					{
						type: "anthropicServerTool",
						block: {
							type: "web_search_tool_result",
							tool_use_id: "srvtoolu_1",
							content: [{ type: "web_search_result", encrypted_content: "ENCRYPTED_SERVER_RESULT" }],
						},
					},
				],
				{
					errorMessage: `boom ${secret}`,
					providerPayload: { type: "openaiResponsesHistory", items: [{ note: "OPAQUE_REPLAY" }] },
				},
			),
			bashMessage(
				{
					command: `echo ${secret}`,
					output: `out ${secret}`,
					meta: {
						source: { type: "path", value: `/home/${secret}/log` },
						diagnostics: { summary: `diag ${secret}`, messages: [`msg ${secret}`] },
						minimized: { filter: `lint-${secret}`, inputBytes: 1960, outputBytes: 27, artifactId: "2" },
					},
				},
				"a1",
			),
		];
		const source = JSON.stringify(entries);
		const flat = snapshot(entries, redactor(secret));
		for (const forbidden of [secret, "OPAQUE_REPLAY", "ENCRYPTED_SERVER_RESULT"])
			expect(flat).not.toContain(forbidden);
		expect(JSON.stringify(entries)).toBe(source);
	});

	test("strips reasoning_details from thinking and tool calls but preserves Gemini signatures", () => {
		const secret = "share-details-secret-ABCDE";
		const gemini = JSON.stringify({ perCall: { google: { thought_signature: "gemini-call-signature" } } });
		const encrypted = JSON.stringify({
			perCall: { type: "reasoning.encrypted", id: "call_1", data: "encrypted-blob", index: 1 },
		});
		const flat = snapshot(
			[
				assistant([
					{
						type: "thinking",
						thinking: `Use ${secret} now.`,
						thinkingSignature: JSON.stringify({
							reasoningDetails: [{ type: "reasoning.text", text: `Use ${secret} now.`, index: 0 }],
							field: "reasoning",
						}),
					},
					{ type: "toolCall", id: "call_1", name: "get_weather", arguments: {}, thoughtSignature: encrypted },
					{ type: "toolCall", id: "call_2", name: "get_weather", arguments: {}, thoughtSignature: gemini },
				]),
			],
			redactor(secret),
		);
		expect(flat).not.toContain(secret);
		expect(flat).not.toContain("encrypted-blob");
		expect(flat).toContain('"thinkingSignature":"reasoning"');
		expect(flat).toContain(JSON.stringify(gemini));
	});

	test("redacts and pre-scans all title-change fields and the bash minimizer filter", () => {
		const names = ["title", "previous", "trigger", "filter"];
		const secrets = names.map(name => `PLAIN_${name.toUpperCase()}`);
		const friendly = names.map(name => `TOK${name.toUpperCase()}ABC`);
		const [title, previousTitle, trigger, filter] = names.map(name => `tok_${name}_abc`);
		const entries = [
			titleChange(title, previousTitle, trigger),
			bashMessage(
				{
					meta: { minimized: { filter, inputBytes: 1960, outputBytes: 27, artifactId: "2" } },
				},
				"title-1",
			),
		];
		const source = JSON.stringify(entries);
		const flat = snapshot(
			entries,
			new SecretObfuscator([
				...secrets.map((secret, i) => plain(secret, friendly[i])),
				...names.map(name => ({ type: "regex" as const, content: `tok_${name}_[a-z]+` })),
			]),
			{ title: secrets.join(" ") },
		);
		for (const forbidden of [title, previousTitle, trigger, filter, ...friendly])
			expect(flat).not.toContain(forbidden);
		expect(flat).toContain('"inputBytes":1960');
		expect(flat).toContain('"artifactId":"2"');
		expect(JSON.stringify(entries)).toBe(source);
	});

	const plainSecret = "OTHERSECRET";
	const friendlyName = "TOKABC123";
	const regexSecret = "tok_abc123";
	const imageData = `binary noise ${regexSecret} more noise`;

	test.each([
		{
			field: "later bash output",
			entry: bashMessage({ output: `token is ${regexSecret}` }),
			collision: true,
			retained: false,
		},
		{
			field: "raw image bytes",
			entry: message("img", { role: "user", content: [{ type: "image", data: imageData, mimeType: "image/png" }] }),
			collision: false,
			retained: true,
		},
		{
			field: "opaque replay",
			entry: assistant([], { providerPayload: { items: [{ note: regexSecret }] } }),
			collision: false,
			retained: false,
		},
		{
			field: "image-shaped tool arguments",
			entry: assistant([
				{ type: "toolCall", id: "c", name: "read", arguments: { type: "image", value: regexSecret } },
			]),
			collision: true,
			retained: false,
		},
	])("pre-scans $field only when redacting it", ({ entry, collision, retained }) => {
		const obfuscator = new SecretObfuscator([
			plain(plainSecret, friendlyName),
			{ type: "regex", content: "tok_[a-z0-9]+" },
		]);
		const flat = snapshot([entry], obfuscator, { title: `investigating ${plainSecret}` });
		expect(flat).not.toContain(plainSecret);
		if (retained) expect(flat).toContain(imageData);
		else expect(flat).not.toContain(regexSecret);
		if (collision) {
			expect(flat).not.toContain(`${friendlyName}_`);
			const recovered = obfuscator.deobfuscate(flat);
			expect(recovered).toContain(plainSecret);
			expect(recovered).toContain(regexSecret);
			expect(obfuscator.deobfuscate(recovered)).toBe(recovered);
		} else {
			expect(flat).toContain(`${friendlyName}_`);
		}
	});
});

describe("normalizeShareServerUrl", () => {
	test("strips trailing slashes and falls back to the default", () => {
		expect(normalizeShareServerUrl("https://my.omp.sh/s/")).toBe("https://my.omp.sh/s");
		expect(normalizeShareServerUrl("https://example.com/s///")).toBe("https://example.com/s");
		expect(normalizeShareServerUrl(undefined)).toBe("https://my.omp.sh/s");
		expect(normalizeShareServerUrl("   ")).toBe("https://my.omp.sh/s");
	});
});

function shareServer() {
	const uploads: Uint8Array<ArrayBuffer>[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			uploads.push(new Uint8Array(await request.arrayBuffer()));
			return Response.json({ id: "blobshareid01" });
		},
	});
	return { server, uploads, base: `http://localhost:${server.port}` };
}

async function decodeUpload(url: string, uploaded: Uint8Array<ArrayBuffer>): Promise<SessionData> {
	const key = await crypto.subtle.importKey("raw", Buffer.from(url.split("#")[1], "base64url"), "AES-GCM", false, [
		"decrypt",
	]);
	return open(key, uploaded);
}

describe("shareSession", () => {
	test("omits persisted cache-routing keys from sealed uploads regardless of secret redaction", async () => {
		using tempDir = TempDir.createSync("@omp-share-cache-keys-");
		const file = tempDir.join("session.jsonl");
		const data = sessionData([messageEntry("e1", null, "share me")], "e1", {
			id: "child-session",
			cwd: tempDir.path(),
			providerPromptCacheKey: "private-explicit-affinity",
			taskPromptCacheKey: "private-parent-provider-session:reviewer",
		});
		const persisted = `${[data.header, ...data.entries].map(entry => JSON.stringify(entry)).join("\n")}\n`;
		await Bun.write(file, persisted);
		const sm = await SessionManager.open(file);
		const { server, uploads, base } = shareServer();
		try {
			for (const obfuscator of [redactor("unrelated-secret"), undefined]) {
				const result = await shareSession(sm, { serverUrl: base, obfuscator });
				const opened = await decodeUpload(result.url, uploads.pop()!);
				expect(opened.header?.taskPromptCacheKey).toBeUndefined();
				expect(opened.header?.providerPromptCacheKey).toBeUndefined();
				expect(JSON.stringify(opened)).not.toContain("private-");
				expect(opened.header?.id).toBe(data.header!.id);
				expect(opened.leafId).toBe("e1");
				expect(opened.entries).toEqual(sm.getEntries());
			}
			expect(sm.getHeader()).toMatchObject(data.header!);
			expect(await Bun.file(file).text()).toBe(persisted);
		} finally {
			server.stop(true);
			await sm.close();
		}
	});

	test("default store uploads a decryptable snapshot and uses the server-issued share ID", async () => {
		const entries = [messageEntry("e1", null, "share me"), messageEntry("e2", "e1", "second")];
		const { server, uploads, base } = shareServer();
		try {
			const result = await shareSession(manager(sessionData(entries, "e2")), { serverUrl: base });
			expect(result.method).toBe("server");
			expect(result.gistUrl).toBeUndefined();
			expect(result.url.split("#")[0]).toBe(`${base}/blobshareid01`);
			expect(uploads).toHaveLength(1);
			expect((await decodeUpload(result.url, uploads[0])).entries).toEqual(entries);
		} finally {
			server.stop(true);
		}
	});
});

describe("share command", () => {
	test("rejects a missing path without creating or uploading a session", async () => {
		using tempDir = TempDir.createSync("@omp-share-missing-");
		const sessionArg = "./ghost.jsonl";
		const missingSession = path.join(tempDir.path(), "ghost.jsonl");
		const proc = Bun.spawn([process.execPath, CLI_ENTRY, "share", sessionArg], {
			cwd: tempDir.path(),
			env: {
				...process.env,
				NO_COLOR: "1",
				PI_CODING_AGENT_DIR: path.join(tempDir.path(), "agent"),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);

		expect(exitCode).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toBe(`Session "${sessionArg}" not found.\n`);
		expect(await Bun.file(missingSession).exists()).toBe(false);
	});

	test("shares a session the configured SQL storage holds", async () => {
		using tempDir = TempDir.createSync("@omp-share-sql-");
		let uploaded: Uint8Array<ArrayBuffer> | null = null;
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				uploaded = new Uint8Array(await req.arrayBuffer());
				return Response.json({ id: "sqlshareid001" });
			},
		});
		try {
			const agentDir = path.join(tempDir.path(), "agent");
			await Bun.write(path.join(agentDir, "config.yml"), `share:\n  serverUrl: http://localhost:${server.port}\n`);
			// What `session.storage: sql` reads: the database named by the connection-string file.
			const database = `sqlite://${path.join(tempDir.path(), "sessions.db")}`;
			const dsnFile = path.join(tempDir.path(), "dsn");
			await Bun.write(dsnFile, `${database}\n`);
			const sessionFile = path.join(tempDir.path(), "sessions/--project--/2026-10-04T00-00-00-000Z_sql-share.jsonl");
			const client = new SQL(database);
			const storage = await SqlSessionStorage.create({ client });
			const header = {
				type: "session",
				version: 3,
				id: "sql-share",
				timestamp: "2026-10-04T00:00:00.000Z",
				cwd: tempDir.path(),
			};
			const entry = messageEntry("u1", null, "only in the table");
			await storage.writeText(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
			await client.end();

			const proc = Bun.spawn([process.execPath, CLI_ENTRY, "share", sessionFile], {
				cwd: tempDir.path(),
				env: {
					...process.env,
					NO_COLOR: "1",
					PI_CODING_AGENT_DIR: agentDir,
					OMP_SESSION_STORAGE: "sql",
					OMP_SESSION_SQL_DSN_FILE: dsnFile,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);

			expect(exitCode, stderr).toBe(0);
			const keyText = stdout.match(/#(\S+)/)?.[1] ?? "";
			const key = await crypto.subtle.importKey("raw", Buffer.from(keyText, "base64url"), "AES-GCM", false, [
				"decrypt",
			]);
			const opened = await open(key, uploaded as unknown as Uint8Array<ArrayBuffer>);
			expect(JSON.stringify(opened)).toContain("only in the table");
		} finally {
			server.stop(true);
		}
	}, 30_000);
});
