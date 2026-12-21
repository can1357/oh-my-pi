/** Browser-safe SQLite lock diagnostics stubs: host file-lock introspection is unavailable in browsers. */

/** SQLite file-lock shimming is a native host operation; returns `false` in browsers. */
export function installSqliteLockShim() {
	return false;
}

/** Browser environments cannot inspect host file locks; returns `null`. */
export function heldFileKind() {
	return null;
}
