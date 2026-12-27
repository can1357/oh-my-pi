import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { BlobStore, blobPackPath, isBlobRef, parseBlobPackRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile, resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastSessionTransfer, packSession, unpackSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { getBlobsDir, isRecord, setAgentDir } from "@oh-my-pi/pi-utils";
import { readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

const IMAGE_DATA = Buffer.alloc(4096, 7).toString("base64");
const TRACE: ShellTrace = { v: 1, seq: 1, t_ns: 0, script: `echo ${"x".repeat(4096)}`, units: [] };

const headerOf = (entries: FileEntry[]) => entries[0] as SessionHeader;

function userImage(entries: FileEntry[]): ImageContent | undefined {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string")
			continue;
		const image = entry.message.content.find((block): block is ImageContent => block.type === "image");
		if (image) return image;
	}
}

function bashTrace(entries: FileEntry[]): unknown {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		if (isRecord(entry.message.details)) return entry.message.details.trace;
	}
}

/** A closed session holding one bash result with {@link TRACE}, and the `blobpack:` ref its line keeps. */
async function writeBashSession(cwd: string): Promise<{ session: SessionManager; source: string; packRef: string }> {
	const session = SessionManager.create(cwd);
	session.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	session.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		details: { trace: TRACE },
		isError: false,
		timestamp: 2,
	});
	await session.flush();
	const source = session.getSessionFile()!;
	await session.close();
	const packRef = (await Bun.file(source).text()).match(/blobpack:[^"]+/)![0];
	return { session, source, packRef };
}

describe("omp session pack/unpack archive", () => {
	const dirs = useTempAgentDir("omp-session-transfer-");
	const cloudCwd = () => path.join(dirs.dir, "cloud", "project");

	/** Packs a laptop session (image turn, bash trace, subagent transcript, tool artifact) and switches to the cloud agent dir. */
	async function packLaptopSession(): Promise<{ source: string; archive: string; id: string; packRef: string }> {
		const { session, source, packRef } = await writeBashSession(dirs.cwd);
		const reopened = await SessionManager.open(source);
		reopened.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "what is in this screenshot?" },
				{ type: "image", data: IMAGE_DATA, mimeType: "image/png" },
			],
			timestamp: 3,
		});
		reopened.appendMessage(makeAssistantMessage());
		await reopened.flush();
		await reopened.close();
		const artifacts = source.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0-Explore.jsonl"), '{"type":"session","id":"sub","cwd":"/x"}\n');
		await Bun.write(path.join(artifacts, "1.bash.log"), "build output");
		const archive = path.join(dirs.dir, "out", "session.tar");
		expect((await packSession(source, archive)).missingBlobs).toEqual([]);
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		return { source, archive, id: session.getSessionId(), packRef };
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
		const { source, archive, packRef } = await packLaptopSession();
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

		// The trace's pack record lands back at its ref's offset in this machine's pack, not as a loose blob.
		expect(bashTrace(after)).toEqual(TRACE);
		const members = await readArchiveEntries({ path: archive, format: "tar" });
		const manifest = JSON.parse(new TextDecoder().decode(members.get("manifest.json")));
		expect(manifest.version).toBe(2);
		const frameHash: string = manifest.blobPackFrames[packRef];
		expect(members.has(`blobs/${frameHash}`)).toBe(true);
		expect(await new BlobStore(getBlobsDir()).has(frameHash)).toBe(false);
	});

	it("carries the pack records a gzip-compressed child transcript references", async () => {
		const child = await writeBashSession(dirs.cwd);
		const parent = SessionManager.create(dirs.cwd);
		parent.appendMessage({ role: "user", content: "delegate", timestamp: 1 });
		parent.appendMessage(makeAssistantMessage());
		await parent.flush();
		const source = parent.getSessionFile()!;
		await parent.close();
		const childArchive = path.join(source.slice(0, -".jsonl".length), "0-Child.jsonl.gz");
		await Bun.write(childArchive, Bun.gzipSync(await Bun.file(child.source).bytes()));

		const archive = path.join(dirs.dir, "out", "gz-child.tar");
		expect((await packSession(source, archive)).missingBlobs).toEqual([]);
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		await unpackSession(archive, { cwd: cloudCwd() });
		expect(new BlobStore(getBlobsDir()).getPackedSync(child.packRef)?.toString()).toBe(JSON.stringify(TRACE));
	});

	it("packs a session without pack records as a version 1 archive", async () => {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const source = session.getSessionFile()!;
		await session.close();
		const archive = path.join(dirs.dir, "out", "plain.tar");
		await packSession(source, archive);
		const members = await readArchiveEntries({ path: archive, format: "tar" });
		expect(JSON.parse(new TextDecoder().decode(members.get("manifest.json")))).toMatchObject({ version: 1 });
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		expect((await unpackSession(archive, { cwd: cloudCwd() })).mode).toBe("created");
		expect(await findSessionFiles(session.getSessionId())).toHaveLength(1);
	});

	it("leaves out a pack record that fails its hash, reports it missing, and the archive still unpacks", async () => {
		const { source, packRef } = await writeBashSession(dirs.cwd);
		const parsed = parseBlobPackRef(packRef)!;
		const packFile = blobPackPath(getBlobsDir(), parsed.pack);
		const bytes = fs.readFileSync(packFile);
		bytes.fill(0, parsed.offset, parsed.offset + parsed.length);
		fs.writeFileSync(packFile, bytes);

		const archive = path.join(dirs.dir, "out", "damaged.tar");
		expect((await packSession(source, archive)).missingBlobs).toEqual([packRef]);
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		expect((await unpackSession(archive, { cwd: cloudCwd() })).mode).toBe("created");
	});

	it("refuses a pack record whose local pack holds other bytes there, before writing anything", async () => {
		const { archive, id, packRef } = await packLaptopSession();
		const parsed = parseBlobPackRef(packRef)!;
		const localPack = blobPackPath(getBlobsDir(), parsed.pack);
		const localBytes = Buffer.concat([Buffer.from("OMPPACK1"), Buffer.alloc(parsed.offset + parsed.length, 0x5a)]);
		fs.mkdirSync(path.dirname(localPack), { recursive: true });
		fs.writeFileSync(localPack, localBytes);

		await expect(unpackSession(archive, { cwd: cloudCwd() })).rejects.toThrow(/would overwrite/);
		expect(await findSessionFiles(id)).toEqual([]);
		expect(fs.readFileSync(localPack).equals(localBytes)).toBe(true);
		expect(fs.readdirSync(getBlobsDir()).filter(name => name !== "packs")).toEqual([]);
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

	it("rejects an archive from a newer format version", async () => {
		const { archive, id } = await packLaptopSession();
		const future = await editArchive(archive, members => {
			const manifest = JSON.parse(new TextDecoder().decode(members.get("manifest.json")));
			members.set("manifest.json", new TextEncoder().encode(JSON.stringify({ ...manifest, version: 3 })));
		});

		await expect(unpackSession(future, { cwd: cloudCwd() })).rejects.toThrow(/version 3.*Update omp/);
		expect(await findSessionFiles(id)).toEqual([]);
	});
});
