/** Browser-safe file polling stub: browsers have no synchronous file stat polling API. */

/**
 * Return a no-op disposer; file polling requires host filesystem access that
 * browsers do not provide.
 */
export function pollFile() {
	return () => {};
}
