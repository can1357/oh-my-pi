import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	parseWslDriveMounts,
	resolveWslHelper,
	stageDesktopHelper,
	windowsPathToWslPath,
} from "../../src/tools/computer/wsl-helper";
import { createWslDesktopSession, type WslEscapeStop } from "../../src/tools/computer/wsl-session";

const fixture = path.join(import.meta.dir, "..", "fixtures", "fake-desktop-helper.ts");
const heartbeatFixture = path.join(import.meta.dir, "..", "fixtures", "fake-heartbeat-helper.ts");
const originalHelper = process.env.OMP_WSL_DESKTOP_HELPER;
const temporary: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-wsl-computer-"));
	temporary.push(dir);
	return dir;
}

function desktopPlatformOf(value: object): unknown {
	return "desktopPlatform" in value ? value.desktopPlatform : undefined;
}

afterEach(() => {
	for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	if (originalHelper === undefined) delete process.env.OMP_WSL_DESKTOP_HELPER;
	else process.env.OMP_WSL_DESKTOP_HELPER = originalHelper;
});

describe("WSL desktop path mapping", () => {
	it("maps drvfs drive mounts and round-trips Windows paths", () => {
		const mounts = [
			"C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000 0 0",
			"D:\\135 /mnt/d 9p rw,noatime,aname=drvfs;path=D:\\;uid=1000;gid=1000 0 0",
			"C:\\134Program\\040Files\\134Docker /Docker/host 9p rw,aname=drvfs;path=C:\\Program Files\\Docker;uid=1000;gid=1000 0 0",
		].join("\n");
		const parsed = parseWslDriveMounts(mounts);
		expect(parsed.get("C")).toBe("/mnt/c");
		expect(parsed.get("D")).toBe("/mnt/d");
		expect(windowsPathToWslPath("C:\\Users\\me\\AppData\\Local", parsed)).toBe("/mnt/c/Users/me/AppData/Local");
		expect(windowsPathToWslPath("/home/me/file.txt", parsed)).toBe("/home/me/file.txt");
		expect(windowsPathToWslPath("Z:\\missing", parsed)).toBeUndefined();
	});
});

describe("desktop helper staging", () => {
	it("stages verified helper bytes and rejects a checksum mismatch", async () => {
		const helperBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03]);
		const checksum = createHash("sha256").update(helperBytes).digest("hex");
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				switch (new URL(request.url).pathname) {
					case "/helper.exe":
						return new Response(helperBytes);
					case "/SHA256SUMS.txt":
						return new Response(`${checksum}  omp-desktop-helper-win32-x64.exe\n`);
					case "/bad.txt":
						return new Response(`${"0".repeat(64)}  omp-desktop-helper-win32-x64.exe\n`);
					default:
						return new Response("not found", { status: 404 });
				}
			},
		});
		const baseUrl = `http://127.0.0.1:${server.port}`;
		const directory = tempDir();
		const destination = path.join(directory, "helper.exe");
		const badDestination = path.join(directory, "bad-helper.exe");
		try {
			await stageDesktopHelper({
				url: `${baseUrl}/helper.exe`,
				checksumsUrl: `${baseUrl}/SHA256SUMS.txt`,
				destination,
			});
			expect(fs.readFileSync(destination)).toEqual(Buffer.from(helperBytes));

			await expect(
				stageDesktopHelper({
					url: `${baseUrl}/helper.exe`,
					checksumsUrl: `${baseUrl}/bad.txt`,
					destination: badDestination,
				}),
			).rejects.toThrow("SHA-256 mismatch");
			expect(fs.existsSync(badDestination)).toBe(false);
		} finally {
			server.stop(true);
		}
	});
});

describe("WSL desktop session", () => {
	it("serves cached getters, materializes capture bytes, and relays Escape stops", async () => {
		const capturePath = path.join(os.tmpdir(), "fake-helper-capture.png");
		const escapeStop = Promise.withResolvers<WslEscapeStop>();
		const session = await createWslDesktopSession({
			escapeStopKey: "probe",
			helper: { path: fixture, version: "19.8.11" },
			onEscapeStop: stop => escapeStop.resolve(stop),
		});
		try {
			expect(session.capabilities.backend).toBe("win32");
			expect(session.capabilities.displayServer).toBe("windows");
			expect(session.screenState).toEqual({ screenLocked: false, displayAsleep: false });
			expect(session.controlState()).toEqual({ active: false });
			expect(desktopPlatformOf(session)).toBe("win32");

			const capture = await session.capture("desktop");
			expect([...capture.data]).toEqual([1, 2, 3]);
			expect(fs.existsSync(capturePath)).toBe(false);
			expect(await session.listWindows()).toEqual([]);

			const stop = await escapeStop.promise;
			expect(stop.count).toBe(1);
			expect(session.escapeStops).toBe(1);
		} finally {
			await session.close();
		}
	});

	it("keeps the helper alive with periodic heartbeats", async () => {
		const escapeStop = Promise.withResolvers<WslEscapeStop>();
		const session = await createWslDesktopSession({
			escapeStopKey: "probe",
			heartbeatIntervalMs: 10,
			helper: { path: heartbeatFixture, version: "19.8.11" },
			onEscapeStop: stop => escapeStop.resolve(stop),
		});
		try {
			const stop = await escapeStop.promise;
			expect(stop.count).toBe(5);
			expect(await session.listWindows()).toEqual([]);
		} finally {
			await session.close();
		}
	});

	it("honors the explicit helper override without probing the Windows host", async () => {
		process.env.OMP_WSL_DESKTOP_HELPER = fixture;
		const resolved = await resolveWslHelper();
		expect(resolved.path).toBe(fixture);
	});
});
