import { afterEach, expect, setSystemTime, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { providerPauseReason } from "@oh-my-pi/pi-ai/registry/oauth";
import { withEnv } from "./helpers";
import { verifyKeyLogin } from "./helpers/uai8";

test("resolves YOLO_AUTO_API_KEY from the environment", () =>
	withEnv({ YOLO_AUTO_API_KEY: "yolo-env-key" }, () => expect(getEnvApiKey("yolo-auto")).toBe("yolo-env-key")));

/** Yolo-Auto's scheduled shutdown (`disabled … from=` in auth/yolo-auto.kdl). */
const SHUTDOWN = Date.parse("2026-12-18T00:00:00Z");

afterEach(() => setSystemTime());

test.each([200, 401])("validates against /models before saving a pasted Yolo-Auto key: HTTP %d", status => {
	setSystemTime(SHUTDOWN - 1);
	return verifyKeyLogin("yolo-auto", "Yolo-Auto", "https://yolo-auto.com/v1/models", status);
});

test("pauses Yolo-Auto exactly at its scheduled shutdown", () => {
	setSystemTime(SHUTDOWN - 1);
	expect(providerPauseReason("yolo-auto")).toBeUndefined();
	setSystemTime(SHUTDOWN);
	expect(providerPauseReason("yolo-auto")).toContain("shut down");
});
