/** Encode a writer or owner frame for black-box tests of the native relay. */
export function touchFrame(kind: number, id: string, ...body: Uint8Array[]): Buffer {
	const header = Buffer.allocUnsafe(7);
	header.writeUInt32LE(3 + id.length + body.reduce((n, b) => n + b.length, 0));
	header.set([1, kind, id.length], 4);
	return Buffer.concat([header, Buffer.from(id, "ascii"), ...body]);
}
