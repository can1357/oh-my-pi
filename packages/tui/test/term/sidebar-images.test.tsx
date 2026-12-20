/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { signal } from "@oh-my-pi/pi-tui";
import { anchoredRows } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { KittyTerminal } from "kitty-vt-wasm";
import { memoryHost } from "../helpers/ttui1";

const png = decodeSixelToPng(Buffer.from(`\x1bP9;1;0q"1;1;72;72#1;2;100;0;0${"#1!72~$-".repeat(12)}\x1b\\`));
const image = { png, row: 0, col: 2, width: 8, height: 4, pixelWidth: 72, pixelHeight: 72 };

async function session(protocol: string, placeholders = false) {
	const vt = KittyTerminal.createSync({ columns: 80, rows: 6 });
	const blob = registerBlob(png, "image/png");
	const full = signal(false);
	const active = signal(true);
	const label = signal("fallback");
	const first = signal("top");
	const transcript = anchoredRows("\x1b]1337;File=inline=1;width=2;height=2:AA==\x07", 2);
	const heading = "\x1b]66;s=2;Title\x1b\\";
	const s = await memoryHost(
		() => ({
			main:
				protocol === "kitty" ? (
					<image w={72} h={72} blob={blob} alt="transcript" />
				) : (
					<canvas paint={() => [first(), "", ...(protocol === "iterm" ? transcript : [heading, ""])]} />
				),
		}),
		{
			terminal: {
				columns: vt.columns,
				rows: vt.rows,
				env: { PI_FORCE_IMAGE_PROTOCOL: protocol, PI_KITTY_PLACEHOLDERS: placeholders ? "1" : "0" },
				onWrite: bytes => vt.write(bytes),
			},
			host: {
				screen: () => "fullscreen",
				frameInterval: 0,
				sidebar: () => ({ width: 8, render: () => ["agents"] }),
				rightSidebar: () => ({
					width: 12,
					fullscreen: full(),
					render: () => [`| ${label()} |`],
					images: () => (active() ? [image] : []),
				}),
			},
		},
	);
	return {
		vt,
		full,
		active,
		label,
		first,
		output: () => s.term.output.join(""),
		encoded: () => s.host.driver.images.whenEncoded(),
		async next(change?: () => void) {
			const before = s.term.output.length;
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = s.host.onFrame(() => {
				off();
				resolve();
			});
			change?.();
			s.host.requestFrame();
			await promise;
			return s.term.output.slice(before).join("");
		},
		async [Symbol.asyncDispose]() {
			try {
				await s[Symbol.asyncDispose]();
			} finally {
				releaseBlob(blob);
				vt.dispose();
			}
		},
	};
}

it("keeps the text fallback on a terminal without graphics", async () => {
	await using s = await session("none");
	expect(s.vt.line(0)).toEndWith("| fallback |");
});

it("shares one Kitty upload with the transcript but removes only the sidebar bands", async () => {
	await using s = await session("kitty");
	const visible = () => new Set(s.vt.graphicsPlacements().map(p => `${p.imageId}:${p.placementId}`)).size;
	expect(s.output().match(/\x1b_Ga=t,/g)).toHaveLength(1);
	expect(s.output()).toContain("\x1b[71G\x1b_Ga=p,");
	expect(visible()).toBe(8);
	expect(await s.next()).not.toContain("\x1b_Ga=");
	await s.next(() => s.active.set(false));
	expect(visible()).toBe(4);
	expect(s.vt.line(0)).toEndWith("| fallback |");
	expect(await s.next(() => s.active.set(true))).not.toContain("\x1b_Ga=t,");
	expect(visible()).toBe(8);
});

it("writes Kitty placeholders as cells and restores text when they disappear", async () => {
	await using s = await session("kitty", true);
	expect(s.vt.cell(70, 0)?.ch).toBe("\u{10EEEE}");
	expect(s.vt.cell(77, 3)?.decorationFg).not.toBeNull();
	await s.next(() => s.active.set(false));
	expect(s.vt.line(0)).toEndWith("| fallback |");
});

it("redraws the taller of two iTerm images sharing an anchor and translates fullscreen draws", async () => {
	await using s = await session("iterm");
	const file = "\x1b7\x1b[3A\x1b]1337;File=inline=1;width=8;height=4:";
	expect(s.output()).toContain(`\x1b[71G${file}`);
	expect(s.output()).not.toContain("fallback");
	expect(await s.next()).not.toContain(file);
	expect(await s.next(() => s.first.set("changed"))).toContain(file);
	await s.next(() => s.label.set("        "));
	const cleanup = await s.next(() => s.active.set(false));
	expect(cleanup).toContain("changed");
	expect(cleanup).not.toContain(file);
	const full = await s.next(() => {
		s.active.set(true);
		s.full.set(true);
	});
	expect(full).toContain(`\x1b[3G${file}`);
	expect(full).not.toContain("agents");
});

it("replaces pending SIXEL fallback when encoding finishes, without repeating the raster", async () => {
	await using s = await session("sixel");
	await s.encoded();
	await s.next();
	expect(s.output()).toMatch(/\x1b\[71G\x1b7\x1b\[3A\x1bP[\d;]*q/);
	expect(s.vt.line(2)).toContain("T");
	expect(await s.next()).not.toMatch(/\x1bP[\d;]*q/);
	await s.next(() => s.active.set(false));
	expect(s.vt.line(0)).toEndWith("| fallback |");
});
