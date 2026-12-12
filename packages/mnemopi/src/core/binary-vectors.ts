export { cosineSimilarity } from "./vector-math";

const POPCOUNT_TABLE = new Uint8Array(256);
for (let i = 0; i < POPCOUNT_TABLE.length; i += 1) {
	let value = i;
	let count = 0;
	while (value !== 0) {
		value &= value - 1;
		count += 1;
	}
	POPCOUNT_TABLE[i] = count;
}
