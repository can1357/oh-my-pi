import { expect, it } from "bun:test";
import {
	normalizeTinyModelDtype,
	resolveTinyModelDtypeOverride,
	TINY_MODEL_DTYPE_DEFAULT,
	TINY_MODEL_DTYPE_SETTING_VALUES,
	tinyModelDtypeSettingToEnv,
} from "@oh-my-pi/pi-coding-agent/tiny/dtype";

it("treats a blank override as unset, normalizes known values, and rejects unsupported precision", () => {
	for (const input of [undefined, "   "]) expect(resolveTinyModelDtypeOverride(input)).toBeUndefined();
	expect(resolveTinyModelDtypeOverride("  FP16 ")).toBe("fp16");
	expect(() => resolveTinyModelDtypeOverride("int4")).toThrow("Unsupported PI_TINY_DTYPE");
});

it("maps each setting to a worker override, except the per-model sentinel", () => {
	expect(tinyModelDtypeSettingToEnv(undefined)).toBeUndefined();
	for (const value of TINY_MODEL_DTYPE_SETTING_VALUES) {
		const expected = value === TINY_MODEL_DTYPE_DEFAULT ? undefined : value;
		const env = tinyModelDtypeSettingToEnv(value);
		expect(normalizeTinyModelDtype(env)).toBe(expected);
	}
});
