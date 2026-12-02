import { expect, it } from "bun:test";
import { generateRoomKey, importRoomKey, open, seal } from "../src/lib/codec";
import { decodeBase64Url } from "../src/lib/link";

it("decrypts the coding-agent interop vector", async () => {
	const key = await importRoomKey(decodeBase64Url("AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK-2vcTL0tk")!);
	const sealed = decodeBase64Url(
		"m0PA1QNfpOGtl_iq1yfKhoux0moFN_WQtCExumBVOWKeHFY_yx7T4s3B5YFUSn6Dc9aAyVsjIjPQXLxqsg8_UQiZ9Q",
	)!;
	expect(await open(key, sealed)).toEqual({ t: "hello", proto: 1, name: "vector" });
});

it("authenticates sealed frames and rejects modified ciphertext", async () => {
	const key = await importRoomKey(generateRoomKey());
	const frame = { t: "prompt", text: "hello there" } as const;
	const sealed = await seal(key, frame);
	expect(await open(key, sealed)).toEqual(frame);
	sealed[sealed.length - 1] ^= 0xff;
	await expect(open(key, sealed)).rejects.toThrow();
});
