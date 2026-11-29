import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { BlobStore, isBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile, resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastSessionTransfer, packSession, unpackSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { getBlobsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as ar from "@oh-my-pi/pi-utils/ar";
import { readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

const IMAGE_DATA = Buffer.alloc(4096, 7).toString("base64");

const headerOf = (entries: FileEntry[]) => entries[0] as SessionHeader;

function userImage(entries: FileEntry[]): ImageContent | undefined {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string")
			continue;
		const image = entry.message.content.find((block): block is ImageContent => block.type === "image");
		if (image) return image;
	}
}

describe("omp session pack/unpack archive", () => {
	const dirs = useTempAgentDir("omp-session-transfer-");
	const cloudCwd = () => path.join(dirs.dir, "cloud", "project");

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** A laptop session with an image turn, a subagent transcript, and a tool artifact; returns its file and id. */
	async function createLaptopSession(): Promise<{ source: string; id: string }> {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "what is in this screenshot?" },
				{ type: "image", data: IMAGE_DATA, mimeType: "image/png" },
			],
			timestamp: 1,
		});
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const source = session.getSessionFile()!;
		await session.close();
		const artifacts = source.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0-Explore.jsonl"), '{"type":"session","id":"sub","cwd":"/x"}\n');
		await Bun.write(path.join(artifacts, "1.bash.log"), "build output");
		return { source, id: session.getSessionId() };
	}

	/** Packs a laptop session from {@link createLaptopSession} and switches to the cloud agent dir. */
	async function packLaptopSession(): Promise<{ source: string; archive: string; id: string }> {
		const { source, id } = await createLaptopSession();
		const archive = path.join(dirs.dir, "out", "session.tar");
		expect((await packSession(source, archive)).missingBlobs).toEqual([]);
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		return { source, archive, id };
	}

	/** Rewrites one archive member and returns the edited archive's path. */
	async function editArchive(archive: string, edit: (members: Map<string, Uint8Array>) => void): Promise<string> {
		const members = await readArchiveEntries({ path: archive, format: "tar" });
		edit(members);
		const edited = path.join(dirs.dir, "edited.tar");
		await writeArchive(edited, "tar", members);
		return edited;
	}

	it("lands in the target cwd with identical entries, rewritten cwd, artifacts, and hydratable images", async () => {
		const { source, archive } = await packLaptopSession();
		const result = await unpackSession(archive, { cwd: cloudCwd() });

		expect(result.mode).toBe("created");
		expect(path.dirname(result.sessionFile)).toBe(SessionManager.getDefaultSessionDir(cloudCwd()));
		const before = await loadEntriesFromFile(source);
		const after = await loadEntriesFromFile(result.sessionFile);
		expect(headerOf(after).id).toBe(headerOf(before).id);
		expect(headerOf(after).cwd).toBe(path.resolve(cloudCwd()));
		expect(after.slice(1, -1)).toEqual(before.slice(1));
		expect(after.at(-1)).toMatchObject({ type: "custom_message", display: true });
		expect(lastSessionTransfer(after)).toEqual({
			kind: "arrived",
			fromCwd: path.resolve(dirs.cwd),
			cwd: path.resolve(cloudCwd()),
		});

		const artifacts = result.sessionFile.slice(0, -".jsonl".length);
		expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("build output");
		expect(await Bun.file(path.join(artifacts, "0-Explore.jsonl")).text()).toContain('"id":"sub"');

		// The journal keeps a blob ref; the bytes come from this machine's blob store.
		expect(isBlobRef(userImage(after)?.data ?? "")).toBe(true);
		await resolveBlobRefsInEntries(after, new BlobStore(getBlobsDir()));
		expect(userImage(after)?.data).toBe(IMAGE_DATA);
	});

	it("rejects a tampered blob before writing anything", async () => {
		const { archive, id } = await packLaptopSession();
		let blobName = "";
		const tampered = await editArchive(archive, members => {
			blobName = [...members.keys()].find(name => name.startsWith("blobs/"))!;
			const bytes = new Uint8Array(members.get(blobName)!);
			bytes[0] ^= 0xff;
			members.set(blobName, bytes);
		});

		await expect(unpackSession(tampered, { cwd: cloudCwd() })).rejects.toThrow(/sha256/);
		expect(await findSessionFiles(id)).toEqual([]);
		expect(await new BlobStore(getBlobsDir()).has(blobName.slice("blobs/".length))).toBe(false);
	});

	// A blob the store holds but the process cannot read is not a missing blob: packing without it would lose
	// the image on the other machine. Windows permissions and root ignore the mode bits the case relies on.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"fails the pack with the read error when a blob the transcript names cannot be read",
		async () => {
			const { source } = await createLaptopSession();
			const archive = path.join(dirs.dir, "out", "session.tar");
			const blobsDir = getBlobsDir();
			// Without search permission on the store, every stat of a blob in it fails with EACCES.
			fs.chmodSync(blobsDir, 0o000);
			try {
				await expect(packSession(source, archive)).rejects.toMatchObject({ code: "EACCES" });
				// Neither the archive nor its staging file is left behind.
				expect(fs.readdirSync(path.dirname(archive))).toEqual([]);
			} finally {
				fs.chmodSync(blobsDir, 0o755);
			}
		},
	);

	// Regression: an archive writer that reads its members whole (`writeArchive`, whose encoder takes
	// a `Blob` member through `arrayBuffer()`) packs the transcript as 0 bytes, with none of its blobs,
	// and reports success; unpacking that archive then fails with "session.jsonl has no session header".
	it("refuses to pack a transcript through an archive writer that does not stream it", async () => {
		const { source } = await createLaptopSession();
		const archive = path.join(dirs.dir, "session.tar");
		// `writeArchive` takes only a list, so the stand-in collects the members before it writes them.
		vi.spyOn(ar, "writeTarArchive").mockImplementation(async (destPath, entries) =>
			writeArchive(destPath, "tar", await Array.fromAsync(entries)),
		);

		await expect(packSession(source, archive)).rejects.toThrow(/only streamed/);
		expect(await Bun.file(archive).exists()).toBe(false);
	});

	it("rejects an archive from a newer format version", async () => {
		const { archive, id } = await packLaptopSession();
		const future = await editArchive(archive, members => {
			const manifest = JSON.parse(new TextDecoder().decode(members.get("manifest.json")));
			members.set("manifest.json", new TextEncoder().encode(JSON.stringify({ ...manifest, version: 2 })));
		});

		await expect(unpackSession(future, { cwd: cloudCwd() })).rejects.toThrow(/version 2/);
		expect(await findSessionFiles(id)).toEqual([]);
	});
});
