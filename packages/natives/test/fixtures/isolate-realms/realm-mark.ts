/** Only the fixture files load this class, so a heap snapshot that names it holds a fixture's realm. */
class IsolateRealmsFixture {}

export function markRealm(): void {
	(globalThis as Record<string, unknown>).isolateRealmsFixture = new IsolateRealmsFixture();
}
