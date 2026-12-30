/** Browser-safe VCS module: error predicates stay usable, native repository operations report browser unavailability. */

function vcsUnavailable(operation) {
	throw new Error(
		`VCS operation \`${operation}\` is unavailable in browser environments: @oh-my-pi/pi-natives/vcs requires the native addon.`,
	);
}

/** True when `error` is a native VCS failure. */
export function isVcsError(error) {
	return error instanceof Error && error.name === "VcsError";
}

/** True when a cherry-pick failed because the commit is already applied. */
export function isEmptyCherryPick(error) {
	return isVcsError(error) && error.code === "EmptyCherryPick";
}

/** Native Git discovery is unavailable in browser environments. */
export function git() {
	vcsUnavailable("git");
}

/** Native repository discovery is unavailable in browser environments. */
export function repo() {
	vcsUnavailable("repo");
}

/** Native repository discovery for display is unavailable in browser environments. */
export function repoForDisplay() {
	vcsUnavailable("repoForDisplay");
}

/** Native repository capability checks are unavailable in browser environments. */
export function require() {
	vcsUnavailable("require");
}

/** Native Git discovery is unavailable in browser environments. */
export function requireGit() {
	vcsUnavailable("requireGit");
}

/** Native Git metadata lookup is unavailable in browser environments. */
export function gitInfo() {
	vcsUnavailable("gitInfo");
}

/** The check for work a Git command would discard is unavailable in browser environments. */
export function discardsWorkSync() {
	vcsUnavailable("discardsWorkSync");
}

/** Native Jujutsu workspace discovery is unavailable in browser environments. */
export function jj() {
	vcsUnavailable("jj");
}

/** Native Jujutsu ancestry checks are unavailable in browser environments. */
export function isPureJj() {
	vcsUnavailable("isPureJj");
}

/** Native repository cloning is unavailable in browser environments. */
export function clone() {
	vcsUnavailable("clone");
}

/** Detaching copied Git metadata is unavailable in browser environments. */
export function detachGitDir() {
	vcsUnavailable("detachGitDir");
}

/** Copying Git objects is unavailable in browser environments. */
export async function copyGitObjects() {
	vcsUnavailable("copyGitObjects");
}

/** Running Git's post-checkout hook is unavailable in browser environments. */
export async function runPostCheckoutHook() {
	vcsUnavailable("runPostCheckoutHook");
}

/** Joining patch fragments is unavailable in browser environments. */
export function joinPatches() {
	vcsUnavailable("joinPatches");
}

/** Validating hunk selections is unavailable in browser environments. */
export function validateHunkSelections() {
	vcsUnavailable("validateHunkSelections");
}
