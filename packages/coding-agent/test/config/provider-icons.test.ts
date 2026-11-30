import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	configuredProviderIconValue,
	providerIconPng,
	saveProviderIcon,
	setConfiguredProviderIcons,
	showProviderIconsFrom,
	writeProviderIconValue,
} from "@oh-my-pi/pi-coding-agent/config/provider-icons";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

/** RGBA at (`x`, `y`) of an unfiltered 8-bit RGBA PNG (what `providerIconPng` writes). */
function pixelAt(png: Uint8Array, x: number, y: number): number[] {
	const view = Buffer.from(png);
	let width = 0;
	const idat: Buffer[] = [];
	for (let offset = 8; offset < view.length;) {
		const length = view.readUInt32BE(offset);
		const type = view.toString("latin1", offset + 4, offset + 8);
		const data = view.subarray(offset + 8, offset + 8 + length);
		if (type === "IHDR") {
			width = data.readUInt32BE(0);
			expect([data[8], data[9]]).toEqual([8, 6]);
		} else if (type === "IDAT") idat.push(data);
		offset += 12 + length;
	}
	const raw = zlib.inflateSync(Buffer.concat(idat));
	const at = y * (width * 4 + 1) + 1 + x * 4;
	return [...raw.subarray(at, at + 4)];
}

/** A one-entry ICO holding a 2×2 32-bit bitmap: red, clear / green, blue (rows top-down). */
function bitmapIco(): Uint8Array {
	const dib = Buffer.alloc(40 + 16 + 8);
	dib.writeUInt32LE(40, 0);
	dib.writeInt32LE(2, 4);
	dib.writeInt32LE(4, 8); // colour rows + AND mask rows
	dib.writeUInt16LE(1, 12);
	dib.writeUInt16LE(32, 14);
	// Bottom-up BGRA: bottom row (green, blue), then top row (red, clear).
	Buffer.from([0, 255, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0]).copy(dib, 40);
	const header = Buffer.alloc(6 + 16);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(1, 4);
	header[6] = 2;
	header[7] = 2;
	header.writeUInt16LE(32, 12);
	header.writeUInt32LE(dib.length, 14);
	header.writeUInt32LE(header.length, 18);
	return Buffer.concat([header, dib]);
}

describe("providerIconPng", () => {
	test("decodes an .ico bitmap entry upright with its alpha", async () => {
		const png = await providerIconPng(bitmapIco());
		const dominant = (pixel: number[]) => pixel.slice(0, 3).indexOf(Math.max(...pixel.slice(0, 3)));
		const topLeft = pixelAt(png, 8, 8);
		const bottomLeft = pixelAt(png, 8, 56);
		const bottomRight = pixelAt(png, 56, 56);
		expect([dominant(topLeft), topLeft[3]]).toEqual([0, 255]);
		expect(pixelAt(png, 56, 8)[3]).toBe(0);
		expect([dominant(bottomLeft), bottomLeft[3]]).toEqual([1, 255]);
		expect([dominant(bottomRight), bottomRight[3]]).toEqual([2, 255]);
	});

	test("centers a wide picture on a transparent square", async () => {
		const red = new Uint8Array(4 * 2 * 3);
		for (let i = 0; i < red.length; i += 3) red[i] = 255;
		const png = await providerIconPng(encodeRawPng(red, 4, 2, 3));
		expect(pixelAt(png, 32, 4)[3]).toBe(0);
		expect(pixelAt(png, 32, 60)[3]).toBe(0);
		expect(pixelAt(png, 32, 32)).toEqual([255, 0, 0, 255]);
	});
});

describe("writeProviderIconValue", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) removeSyncWithRetries(dir);
		dir = undefined;
	});

	test("sets and clears the key, keeping comments and other entries", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "# my providers\nproviders:\n  local:\n    baseUrl: http://localhost:1234 # lan box\n");

		await writeProviderIconValue(file, "local", "cpu");
		await writeProviderIconValue(file, "openai", "provider-icons/openai.png");
		expect(Bun.YAML.parse(fs.readFileSync(file, "utf8"))).toEqual({
			providers: {
				local: { baseUrl: "http://localhost:1234", icon: "cpu" },
				openai: { icon: "provider-icons/openai.png" },
			},
		});

		await writeProviderIconValue(file, "local", undefined);
		await writeProviderIconValue(file, "openai", undefined);
		const text = fs.readFileSync(file, "utf8");
		expect(text).toContain("# my providers");
		expect(text).toContain("# lan box");
		expect(Bun.YAML.parse(text)).toEqual({ providers: { local: { baseUrl: "http://localhost:1234" } } });
	});

	test("fills a bare `providers:` key", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "providers:\n");
		await writeProviderIconValue(file, "local", "cpu");
		expect(Bun.YAML.parse(fs.readFileSync(file, "utf8"))).toEqual({ providers: { local: { icon: "cpu" } } });
	});

	test("an icon-only entry shows the icon and leaves implicit discovery of that provider on", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "providers:\n  ollama:\n    icon: cpu\n");
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, file);
			showProviderIconsFrom(file);
			expect(registry.getError()).toBeUndefined();
			expect(registry.getDiscoverableProviders()).toContain("ollama");
			expect(configuredProviderIconValue("ollama")).toBe("cpu");
		} finally {
			setConfiguredProviderIcons(file, {});
			authStorage.close();
		}
	});

	test("another registry's models.yml leaves the shown icons alone", () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const shown = path.join(dir, "models.yml");
		const other = path.join(dir, "other", "models.yml");
		try {
			setConfiguredProviderIcons(shown, { local: { icon: "cpu" } });
			showProviderIconsFrom(shown);
			setConfiguredProviderIcons(other, { local: { icon: "bug" } });
			setConfiguredProviderIcons(path.join(dir, "missing", "models.yml"), {});
			expect(configuredProviderIconValue("local")).toBe("cpu");
		} finally {
			setConfiguredProviderIcons(shown, {});
			setConfiguredProviderIcons(other, {});
		}
	});

	test("a new picture gets a new file, so the saved value changes", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		const picture = path.join(dir, "pic.png");
		const iconOf = (): string => /icon: (\S+)/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "";
		try {
			fs.writeFileSync(picture, encodeRawPng(new Uint8Array([255, 0, 0]), 1, 1, 3));
			await saveProviderIcon(file, "local", { kind: "image", path: picture });
			const first = iconOf();
			fs.writeFileSync(picture, encodeRawPng(new Uint8Array([0, 0, 255]), 1, 1, 3));
			await saveProviderIcon(file, "local", { kind: "image", path: picture });
			const second = iconOf();
			expect(second).not.toBe(first);
			expect(fs.existsSync(path.join(dir, first))).toBe(true);
			expect(fs.existsSync(path.join(dir, second))).toBe(true);
		} finally {
			setConfiguredProviderIcons(file, {});
		}
	});
});
