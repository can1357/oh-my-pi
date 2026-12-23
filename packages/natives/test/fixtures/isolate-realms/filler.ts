import { test } from "bun:test";

// Bun (1.4.5, 1.5.0) can keep the realm of the file just before the last one through that realm's default 'warning'
// listener, whatever the file did. This file takes that place, so the fixture before it is judged on its own.
test("runs between the fixture and the check", () => {});
