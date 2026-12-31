import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let i = 0; i < 8; i++) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(name: string, body: string): Uint8Array {
	const nameBytes = Buffer.from(name, "utf8");
	const bodyBytes = Buffer.from(body, "utf8");
	const checksum = crc32(bodyBytes);

	const localHeader = Buffer.alloc(30);
	localHeader.writeUInt32LE(0x04034b50, 0);
	localHeader.writeUInt16LE(20, 4);
	localHeader.writeUInt16LE(0, 6);
	localHeader.writeUInt16LE(0, 8);
	localHeader.writeUInt16LE(0, 10);
	localHeader.writeUInt16LE(0, 12);
	localHeader.writeUInt32LE(checksum, 14);
	localHeader.writeUInt32LE(bodyBytes.length, 18);
	localHeader.writeUInt32LE(bodyBytes.length, 22);
	localHeader.writeUInt16LE(nameBytes.length, 26);
	localHeader.writeUInt16LE(0, 28);

	const centralOffset = localHeader.length + nameBytes.length + bodyBytes.length;
	const centralHeader = Buffer.alloc(46);
	centralHeader.writeUInt32LE(0x02014b50, 0);
	centralHeader.writeUInt16LE(20, 4);
	centralHeader.writeUInt16LE(20, 6);
	centralHeader.writeUInt16LE(0, 8);
	centralHeader.writeUInt16LE(0, 10);
	centralHeader.writeUInt16LE(0, 12);
	centralHeader.writeUInt16LE(0, 14);
	centralHeader.writeUInt32LE(checksum, 16);
	centralHeader.writeUInt32LE(bodyBytes.length, 20);
	centralHeader.writeUInt32LE(bodyBytes.length, 24);
	centralHeader.writeUInt16LE(nameBytes.length, 28);
	centralHeader.writeUInt16LE(0, 30);
	centralHeader.writeUInt16LE(0, 32);
	centralHeader.writeUInt16LE(0, 34);
	centralHeader.writeUInt16LE(0, 36);
	centralHeader.writeUInt32LE(0, 38);
	centralHeader.writeUInt32LE(0, 42);

	const centralSize = centralHeader.length + nameBytes.length;
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(centralSize, 12);
	eocd.writeUInt32LE(centralOffset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([localHeader, nameBytes, bodyBytes, centralHeader, nameBytes, eocd]);
}

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
	};
}

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content.flatMap(content => (content.type === "text" ? [content.text] : [])).join("\n");
}

describe("Read local:// archive member selectors", () => {
	let tempDir: TempDir | undefined;

	afterEach(() => {
		LocalProtocolHandler.resetOverrideForTests();
		tempDir?.dispose();
		tempDir = undefined;
	});

	it("reads a ZIP member through both filesystem and local:// spellings", async () => {
		tempDir = TempDir.createSync("omp-local-zip-");
		const cwd = tempDir.path();
		const localDir = path.join(cwd, "local");
		await fs.mkdir(localDir, { recursive: true });
		await Bun.write(path.join(localDir, "plain.zip"), buildStoredZip("open.txt", "VISIBLE\n"));

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => cwd, getSessionId: () => "probe" });
		const tool = new ReadTool(makeSession(cwd));

		expect(textOf(await tool.execute("fs-member", { path: "local/plain.zip:open.txt" }))).toContain("VISIBLE");
		expect(textOf(await tool.execute("local-list", { path: "local://plain.zip" }))).toContain("open.txt");
		expect(textOf(await tool.execute("local-member", { path: "local://plain.zip:open.txt" }))).toContain("VISIBLE");
		expect(textOf(await tool.execute("local-member-range", { path: "local://plain.zip:open.txt:1-1" }))).toContain(
			"VISIBLE",
		);
		await expect(tool.execute("local-missing", { path: "local://missing.zip:open.txt" })).rejects.toThrow(
			"Local file not found",
		);
	});
});
