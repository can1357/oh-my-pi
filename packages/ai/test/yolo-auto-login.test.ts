import { expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";
import { verifyKeyLogin } from "./helpers/uai8";

test("resolves YOLO_AUTO_API_KEY from the environment", () =>
	withEnv({ YOLO_AUTO_API_KEY: "yolo-env-key" }, () => expect(getEnvApiKey("yolo-auto")).toBe("yolo-env-key")));

test.each([200, 401])("validates against /models before saving a pasted Yolo-Auto key: HTTP %d", status =>
	verifyKeyLogin("yolo-auto", "Yolo-Auto", "https://yolo-auto.com/v1/models", status),
);
