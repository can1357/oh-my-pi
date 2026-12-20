import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { cfgBinjaInstall } from "@oh-my-pi/pi-coding-agent/binja/install";
import { cfgBinjaInstallDir } from "@oh-my-pi/pi-coding-agent/binja/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgDisasmBackend } from "@oh-my-pi/pi-coding-agent/disasm/active";
import { DISASM_BACKENDS } from "@oh-my-pi/pi-coding-agent/disasm/backend";
import { formatDatabaseHandle, parseDatabaseHandle } from "@oh-my-pi/pi-coding-agent/disasm/protocol";
import { cfgDisassembler } from "@oh-my-pi/pi-coding-agent/disasm/settings";
import {
	isExecutableHeader,
	locateDatabase,
	parseFatSlices,
	prepareStoreDir,
	selectSlice,
	splitSliceRef,
} from "@oh-my-pi/pi-coding-agent/disasm/store";
import { ghidraHostSupported } from "@oh-my-pi/pi-coding-agent/ghidra/platform";
import { type BinaryView, parseBinaryView } from "@oh-my-pi/pi-coding-agent/tools/read-binary";
import { __resetDirsFromEnvForTests, __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { restoreEnvValue } from "../helpers/settings-test-state";

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"stages each backend under XDG data and locks direct opens of managed databases",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disasm-xdg-"));
		const savedDataHome = process.env.XDG_DATA_HOME;
		const restoreDirs = __saveDirsForTests();
		try {
			const app = path.join(root, "omp");
			await fs.mkdir(app);
			process.env.XDG_DATA_HOME = root;
			delete process.env.PI_CODING_AGENT_DIR;
			delete process.env.OMP_PROFILE;
			delete process.env.PI_PROFILE;
			__resetDirsFromEnvForTests();

			const source = path.join(root, "sample");
			await Bun.write(source, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
			const cases = [
				{ backend: DISASM_BACKENDS.ida, subdir: "idbs", database: "sample.i64" },
				{ backend: DISASM_BACKENDS.ghidra, subdir: "ghidra-projects" },
				{ backend: DISASM_BACKENDS.binja, subdir: "bndbs", database: "sample.bndb" },
			];
			for (const { backend, subdir, database } of cases) {
				const managed = await locateDatabase(backend, source);
				expect(path.dirname(managed.dir)).toBe(path.join(app, subdir));
				await prepareStoreDir(backend, managed);
				expect(await Bun.file(path.join(app, subdir, managed.id, "sample")).exists()).toBe(true);
				if (database) {
					const managedDb = path.join(managed.dir, database);
					await Bun.write(managedDb, "database fixture");
					const direct = await locateDatabase(backend, managedDb);
					expect(direct.lockTarget).toBe(managed.lockTarget);
				}
			}

			const customAgentDir = path.join(root, "custom-agent");
			setAgentDir(customAgentDir);
			for (const { backend, subdir } of cases) {
				const managed = await locateDatabase(backend, source);
				expect(path.dirname(managed.dir)).toBe(path.join(customAgentDir, subdir));
			}
		} finally {
			restoreEnvValue("XDG_DATA_HOME", savedDataHome);
			restoreDirs();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

describe("isExecutableHeader", () => {
	const machO = (magic: number[]) => [...magic, 0, 0, 0, 0];
	it.each<[string, number[], boolean]>([
		["ELF", [0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00], true],
		["PE (DOS header, e_lfanew=0x80)", [0x4d, 0x5a, ...Array<number>(58).fill(0), 0x80, 0x00, 0x00, 0x00], true],
		["8-byte MZ blob", [0x4d, 0x5a, 0xff, 0xfe, 0xc0, 0xc0, 0x90, 0x91], false],
		["Mach-O 32 BE", machO([0xfe, 0xed, 0xfa, 0xce]), true],
		["Mach-O 32 LE", machO([0xce, 0xfa, 0xed, 0xfe]), true],
		["Mach-O 64 BE", machO([0xfe, 0xed, 0xfa, 0xcf]), true],
		["Mach-O 64 LE", machO([0xcf, 0xfa, 0xed, 0xfe]), true],
		["fat Mach-O, nfat_arch=2", [0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02], true],
		["Java 8 class", [0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x34], false],
		["PNG", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], false],
		["shorter than 4 bytes", [0x7f, 0x45, 0x4c], false],
	])("%s → %p", (_name, bytes, expected) => {
		expect(isExecutableHeader(new Uint8Array(bytes))).toBe(expected);
	});
});

/** Big-endian fat header; each entry is `[cputype, cpusubtype, offset, size]`. */
function fatHeader(entries: Array<[number, number, number, number]>, { is64 = false } = {}): Uint8Array {
	const entrySize = is64 ? 32 : 20;
	const view = new DataView(new ArrayBuffer(8 + entries.length * entrySize));
	view.setUint32(0, is64 ? 0xcafebabf : 0xcafebabe);
	view.setUint32(4, entries.length);
	entries.forEach(([cpuType, subtype, offset, size], i) => {
		const at = 8 + i * entrySize;
		view.setUint32(at, cpuType);
		view.setUint32(at + 4, subtype);
		if (is64) {
			view.setBigUint64(at + 8, BigInt(offset));
			view.setBigUint64(at + 16, BigInt(size));
		} else {
			view.setUint32(at + 8, offset);
			view.setUint32(at + 12, size);
		}
	});
	return new Uint8Array(view.buffer);
}

describe("universal Mach-O slices", () => {
	// Mirrors macOS 27 /usr/bin/yes: x86_64, arm64e (pointer-auth capability bit set), and an arm64 subtype lipo cannot name.
	const yes = fatHeader([
		[0x01000007, 3, 0x4000, 0x100],
		[0x0100000c, 0x80000002, 0x110000, 0x200],
		[0x0100000c, 0x8000000c, 0x224000, 0x200],
	]);

	it("names slices like lipo, masking capability bits", () => {
		expect(parseFatSlices(yes)?.map(s => s.arch)).toEqual(["x86_64", "arm64e", "arm64.12"]);
		// A slice table cut short is not a universal binary.
		expect(parseFatSlices(yes.subarray(0, yes.length - 1))).toBeNull();
	});

	it("reads 64-bit fat_arch offsets", () => {
		const slices = parseFatSlices(fatHeader([[0x0100000c, 0, 0x1_0000_0000, 0x10]], { is64: true }));
		expect(slices).toEqual([{ arch: "arm64", cpuType: 0x0100000c, offset: 0x1_0000_0000, size: 0x10 }]);
	});

	it("defaults to the host CPU slice rather than the first, and lists available slices for an unknown arch", () => {
		const slices = parseFatSlices(yes) ?? [];
		expect(selectSlice(slices).arch).toBe(process.arch === "arm64" ? "arm64e" : "x86_64");
		expect(() => selectSlice(slices, "ppc")).toThrow("no ppc slice; available: x86_64, arm64e");
	});

	it("splits a trailing :@arch off a db reference", () => {
		expect(splitSliceRef("bin/yes:@x86_64")).toEqual({ path: "bin/yes", arch: "x86_64" });
		expect(splitSliceRef("bin/yes")).toEqual({ path: "bin/yes" });
		expect(() => splitSliceRef("bin/yes:@")).toThrow("empty slice name");
	});
});

describe("parseBinaryView", () => {
	it.each<[string, BinaryView]>([
		["", { kind: "overview" }],
		["overview", { kind: "overview" }],
		["imports", { kind: "imports" }],
		["main:asm", { kind: "asm", target: "main" }],
		["xrefs:0x401000", { kind: "xrefs", target: "0x401000" }],
		["sub_1000", { kind: "pseudocode", target: "sub_1000" }],
	])("%p → %p", (view, expected) => {
		expect(parseBinaryView(view)).toEqual(expected);
	});

	it("rejects xrefs without a target", () => {
		expect(() => parseBinaryView("xrefs:")).toThrow("xrefs needs a target");
	});
});

describe("disassembler backend selection", () => {
	let withIdalib: string;
	let withoutIdalib: string;
	let withBinja: string;
	let withoutBinja: string;

	beforeAll(async () => {
		withIdalib = await fs.mkdtemp(path.join(os.tmpdir(), "ida-install-"));
		withoutIdalib = await fs.mkdtemp(path.join(os.tmpdir(), "ida-empty-"));
		withBinja = await fs.mkdtemp(path.join(os.tmpdir(), "binja-install-"));
		withoutBinja = await fs.mkdtemp(path.join(os.tmpdir(), "binja-empty-"));
		for (const lib of ["libidalib.dylib", "libidalib.so", "idalib.dll"]) {
			await Bun.write(path.join(withIdalib, lib), "");
		}
		for (const lib of ["libbinaryninjacore.so.1", "libbinaryninjacore.dylib", "binaryninjacore.dll"]) {
			await Bun.write(path.join(withBinja, lib), "");
		}
	});

	afterAll(async () => {
		for (const dir of [withIdalib, withoutIdalib, withBinja, withoutBinja]) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	const ghidra = () => (ghidraHostSupported() ? "ghidra" : undefined);
	const ida = (installed: boolean) => (installed ? withIdalib : withoutIdalib);
	const binja = (installed: boolean) => (installed ? withBinja : withoutBinja);

	it.each<[string, string | undefined, boolean, boolean | undefined, () => string | undefined]>([
		["prefers an idalib install", undefined, true, undefined, () => "ida"],
		["disables every backend even with an idalib install", "none", true, undefined, () => undefined],
		["does not fall back when IDA is selected but unavailable", "ida", false, undefined, () => undefined],
		["falls back to Ghidra without idalib on supported hosts", undefined, false, undefined, ghidra],
		["honors explicit Ghidra selection despite an idalib install", "ghidra", true, undefined, ghidra],
		["keeps IDA first in auto when Binary Ninja is installed too", undefined, true, true, () => "ida"],
		["never picks Binary Ninja in auto, even as the only backend installed", undefined, false, true, ghidra],
		["honors explicit Binary Ninja selection despite an idalib install", "binja", true, true, () => "binja"],
		["does not fall back when Binary Ninja is selected but unavailable", "binja", true, false, () => undefined],
	])("%s", (_name, backend, idaInstalled, binjaInstalled, expected) => {
		const settings = Settings.isolated({
			...(backend && { "disassembler.backend": backend }),
			"ida.installDir": ida(idaInstalled),
			...(binjaInstalled !== undefined && { "binja.installDir": binja(binjaInstalled) }),
		});
		expect<string | undefined>(cfgDisasmBackend.get(settings)).toBe(expected());
	});

	it("does not probe Binary Ninja in auto, but observes its install when explicitly selected", async () => {
		const settings = Settings.isolated({ "ida.installDir": withIdalib, "binja.installDir": withoutBinja });
		const changes: unknown[] = [];
		const stop = cfgDisasmBackend.listen(settings, backend => {
			changes.push(backend);
		});
		try {
			expect(cfgDisasmBackend.get(settings)).toBe("ida");
			expect(settings.valueCache[cfgBinjaInstall.slot]).toBeUndefined();
			cfgBinjaInstallDir.override(settings, withBinja);
			await Promise.resolve();
			expect(settings.valueCache[cfgBinjaInstall.slot]).toBeUndefined();
			expect(changes).toEqual([]);

			cfgDisassembler.override(settings, "binja");
			await Promise.resolve();
			cfgBinjaInstallDir.override(settings, withoutBinja);
			await Promise.resolve();
			expect(changes).toEqual(["binja", undefined]);
		} finally {
			stop();
		}
	});
});

describe("database handles", () => {
	const instance = "0b9d2a52-6c1f-4f0e-9a57-3d1c5e8f7a10";

	it("round-trips a Binary Ninja handle, rejects a non-backend host, and leaves ordinary paths to the caller", () => {
		const handle = formatDatabaseHandle({ backend: "binja", id: "1a2b3c4d5e6f7a8b-true", instance });
		expect(handle).toBe(`dsm://binja/1a2b3c4d5e6f7a8b-true/${instance}`);
		expect(parseDatabaseHandle(handle)).toEqual({ backend: "binja", id: "1a2b3c4d5e6f7a8b-true", instance });
		expect(() => parseDatabaseHandle(`dsm://radare/1a2b3c4d5e6f7a8b-true/${instance}`)).toThrow("Invalid dsm handle");
		expect(parseDatabaseHandle("/tmp/binja/sample")).toBeUndefined();
	});
});
