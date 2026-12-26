//! The host files behind the URL paths an external is spawned with
//! ([`PiHost::spawn`](super::PiHost)).
//!
//! An external has no view of the shell's virtual filesystem, so a
//! `scheme://` path handed to one means nothing there. File-backed schemes
//! (`skill://`, `local://`, `attachment://`, …) alias a real file and resolve
//! to it; rendered ones and schemes no provider serves alias nothing and keep
//! their spelling. So does anything the provider cannot resolve in an
//! argument or an environment value: a program is as often handed a URL as
//! an identifier or as part of a message (`bm read memory://notes/x`,
//! `log.sh 'agent://A; agent://B'`) as it is handed a path. Only a program
//! or working directory the provider rejects fails the spawn, since nothing
//! could run there. `omp` resolves the URLs it is given itself (with their
//! selectors: `omp read skill://x:1-20`), so its arguments and environment
//! are never rewritten.
//!
//! A spawn that names a URL is taken apart ([`split`]) into the [`Names`] to
//! resolve and the [`Rest`] it moves untouched; the provider is awaited
//! with only the names, so the future [`Host::spawn`](crate::bash::Host::spawn)
//! returns owns everything it needs and is `Send`.

use std::{
	io,
	path::{Path, PathBuf},
};

use bstr::{BStr, BString, ByteSlice};

use crate::bash::{
	ChildRedirs, CmdTag, EnvView, Lineage, OsHandle, PgroupSpec, Rlimit, SigSet, SpawnSpec,
	StdioSpec, Vpid,
};

/// What a spawn hands the OS in place of the URLs it names; before
/// [`resolve`], what the command wrote.
pub(super) struct Names {
	/// The program.
	pub path: BString,
	/// The argument vector (`argv[0]` as written).
	pub argv: Vec<BString>,
	/// The environment, `PWD` naming the host working directory.
	pub env:  EnvView,
	/// The working directory.
	pub cwd:  BString,
}

/// The parts of a [`SpawnSpec`] URL resolution does not touch, owned.
pub(super) struct Rest {
	stdio:       [StdioSpec; 3],
	extra_fds:   Vec<(i32, StdioSpec)>,
	pgroup:      PgroupSpec,
	tag:         CmdTag,
	vpid:        Vpid,
	umask:       u32,
	sigmask_ign: SigSet,
	rlimits:     Vec<(Rlimit, Option<u64>, Option<u64>)>,
	lineage:     Lineage,
	redirs:      Option<ChildRedirs>,
	ctty:        Option<OsHandle>,
}

impl Rest {
	/// Hand `launch` the spawn with the (resolved) `names` in place of the
	/// ones it was split from. Synchronous: nothing of the spec outlives the
	/// call, so no borrow of it crosses an await.
	pub(super) fn launch<R>(self, names: &Names, launch: impl FnOnce(SpawnSpec<'_>) -> R) -> R {
		let Self {
			stdio,
			extra_fds,
			pgroup,
			tag,
			vpid,
			umask,
			sigmask_ign,
			rlimits,
			lineage,
			redirs,
			ctty,
		} = self;
		launch(SpawnSpec {
			path: names.path.as_bstr(),
			argv: &names.argv,
			env: &names.env,
			cwd: names.cwd.as_bstr(),
			stdio,
			extra_fds,
			pgroup,
			tag,
			vpid,
			umask,
			sigmask_ign,
			rlimits: &rlimits,
			lineage,
			redirs,
			ctty,
		})
	}
}

/// Whether `spec` names a URL (program, working directory, an argument
/// containing `://`, or an environment value that is one): then it resolves
/// first, else it spawns as it is.
pub(super) fn names_url(spec: &SpawnSpec<'_>) -> bool {
	if is_url(spec.path) || is_url(spec.cwd) {
		return true;
	}
	let omp_at = omp_argv_index(spec.path.as_bytes(), spec.argv);
	let argv_end = omp_at.unwrap_or(spec.argv.len());
	spec.argv[..argv_end]
		.iter()
		.skip(1)
		.any(|arg| arg.contains_str("://"))
		// The program `omp` itself may be file-backed (`nice local://bin/omp`).
		|| omp_at.is_some_and(|at| spec.argv.get(at).is_some_and(|arg| arg.contains_str("://")))
		|| (omp_at != Some(0) && spec.env.iter().any(|(name, value)| env_url(name, value)))
}

/// The launch of `omp` when `path` with `argv` invokes it locally: `at` is
/// `0` when `omp` is the spawned program itself, or the target index behind
/// known wrappers (`nice`, `nohup`, `npx`, `bunx`, `sudo`, `env`, `time`,
/// `xargs`, `uv run`, …) and their options. `None` for non-`omp` commands and
/// remote (`ssh`) launches. The first launcher is the file `path` names:
/// `argv[0]` is only the name it is given (`exec -a NAME`, `exec -l`).
fn omp_command(path: &[u8], argv: &[BString]) -> Option<crate::bash::launch::Launch> {
	if crate::bash::launch::is_omp(path, cfg!(windows)) {
		return Some(crate::bash::launch::Launch::default());
	}
	let words: Vec<&[u8]> = std::iter::once(path)
		.chain(argv.iter().skip(1).map(|arg| arg.as_bytes()))
		.collect();
	let launch = crate::bash::launch::launch(&words);
	if launch.remote || launch.at >= words.len() {
		return None;
	}
	let program = launch.program(&words)?;
	crate::bash::launch::is_omp(program.as_bytes(), cfg!(windows)).then_some(launch)
}

/// Index of `omp` in `argv` when `path`/`argv` invokes `omp` locally.
fn omp_argv_index(path: &[u8], argv: &[BString]) -> Option<usize> {
	omp_command(path, argv).map(|launch| launch.at)
}

/// Whether the environment variable `name` holds a URL to resolve. `PWD`
/// follows the working directory instead, and a web address aliases no file,
/// so the provider is not asked about one on every spawn.
fn env_url(name: &BStr, value: &BStr) -> bool {
	name != "PWD"
		&& as_path(value)
			.and_then(omp_vfs::url_scheme)
			.is_some_and(|scheme| !matches!(scheme, "http" | "https"))
}

/// Take `spec` apart for a spawn that waits on the provider: the names as
/// written (copied) and the rest (moved, its borrowed slice copied).
pub(super) fn split(spec: SpawnSpec<'_>) -> (Names, Rest) {
	let SpawnSpec {
		path,
		argv,
		env,
		cwd,
		stdio,
		extra_fds,
		pgroup,
		tag,
		vpid,
		umask,
		sigmask_ign,
		rlimits,
		lineage,
		redirs,
		ctty,
	} = spec;
	let names = Names {
		path: BString::from(path.as_bytes()),
		argv: argv.to_vec(),
		env:  env.clone(),
		cwd:  BString::from(cwd.as_bytes()),
	};
	let rest = Rest {
		stdio,
		extra_fds,
		pgroup,
		tag,
		vpid,
		umask,
		sigmask_ign,
		rlimits: rlimits.to_vec(),
		lineage,
		redirs,
		ctty,
	};
	(names, rest)
}

fn is_url(path: &BStr) -> bool {
	as_path(path).is_some_and(omp_vfs::is_virtual_path)
}

/// `bytes` as a path (`None` for bytes that are not one on this platform).
fn as_path(bytes: &[u8]) -> Option<&Path> {
	bytes.to_path().ok()
}

fn path_bytes(path: &Path) -> BString {
	BString::from(path.as_os_str().as_encoded_bytes())
}

/// The host spelling of `names`: every URL the filesystem backs replaced by
/// its file.
pub(super) async fn resolve(fs: &omp_vfs::Fs, names: &Names) -> io::Result<Names> {
	let name = names
		.argv
		.first()
		.map_or_else(|| names.path.to_str_lossy(), |arg| arg.to_str_lossy())
		.into_owned();
	let cwd_bytes: &[u8] = &names.cwd;
	let spawn_dir = match as_path(cwd_bytes) {
		Some(cwd) => match host_path(fs, cwd).await? {
			// A child may write anywhere under its working directory, so it must
			// not start in one the shell itself refuses to change (`skill://`,
			// a read-only `local://`). Arguments still translate: those name
			// single files the program was asked to use.
			Some(backing) => match fs.access(cwd, false, true, false).await {
				Ok(()) => Some(backing),
				Err(err) if err.kind() == io::ErrorKind::ReadOnlyFilesystem => {
					return Err(io::Error::other(format!(
						"cannot run external command '{name}' in read-only working directory {}",
						cwd.display()
					)));
				},
				Err(err) => return Err(unresolved(cwd, &err)),
			},
			None if omp_vfs::is_virtual_path(cwd) && !fs.is_native_local(cwd) => {
				return Err(io::Error::other(format!(
					"cannot run external command '{name}' in virtual working directory {}",
					cwd.display()
				)));
			},
			None => None,
		},
		None => None,
	};
	let path = match as_path(&names.path) {
		Some(program) if omp_vfs::is_virtual_path(program) && !fs.is_native_local(program) => {
			let backing = host_path(fs, program).await?.ok_or_else(|| {
				io::Error::other(format!(
					"{} is a virtual file: an external command cannot run it",
					program.display()
				))
			})?;
			path_bytes(&backing)
		},
		_ => names.path.clone(),
	};
	let command = omp_command(&names.path, &names.argv);
	let omp_at = command.as_ref().map(|launch| launch.at);
	let mut argv = Vec::with_capacity(names.argv.len());
	for (i, arg) in names.argv.iter().enumerate() {
		let host = if i == 0 || omp_at.is_some_and(|at| i > at) {
			None
		} else if command
			.as_ref()
			.is_some_and(|launch| launch.packed && launch.at == i)
		{
			// A command line split into words (`env -S "omp read x"`): its
			// words are the program's own and cannot be resolved apart.
			// Spaces in an ordinary path are not that line.
			None
		} else {
			host_arg(fs, arg.as_bstr()).await
		};
		argv.push(host.unwrap_or_else(|| arg.clone()));
	}
	// What the child's environment says differently from the shell's.
	let mut hosted: Vec<(BString, BString)> = Vec::new();
	if omp_at != Some(0) {
		for (name, value) in names.env.iter() {
			if env_url(name, value)
				&& let Some(host) = host_arg(fs, value).await
			{
				hosted.push((BString::from(name.as_bytes()), host));
			}
		}
	}
	let cwd = match spawn_dir {
		// The shell's `$PWD` keeps the URL spelling; only the child is told
		// the directory it actually starts in, so what it reads from `PWD`
		// agrees with its own `getcwd()`.
		Some(dir) => {
			let dir = path_bytes(&dir);
			hosted.push((BString::from("PWD"), dir.clone()));
			dir
		},
		None => names.cwd.clone(),
	};
	let env = if hosted.is_empty() {
		names.env.clone()
	} else {
		let mut pairs: Vec<(BString, BString)> = names
			.env
			.iter()
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		pairs.append(&mut hosted);
		EnvView::new(pairs)
	};
	Ok(Names { path, argv, env, cwd })
}

/// The host path `path` aliases, if it is a URL the filesystem backs.
async fn host_path(fs: &omp_vfs::Fs, path: &Path) -> io::Result<Option<PathBuf>> {
	if fs.is_native() || !omp_vfs::is_virtual_path(path) {
		return Ok(None);
	}
	fs.backing_path(path)
		.await
		.map_err(|err| unresolved(path, &err))
}

/// A URL the provider could not resolve; `Other`, so the engine prints the
/// reason rather than a bare "No such file".
fn unresolved(path: &Path, err: &io::Error) -> io::Error {
	io::Error::other(format!("cannot resolve {} for an external command: {err}", path.display()))
}

/// `arg` rewritten to the host path it names, if it names one.
///
/// The URL may be the whole argument (`skill://example-skill/tool.py`) or
/// follow a lead that attaches it ([`url_start`]). Anything the filesystem
/// does not route to a backing file, or cannot resolve, is left exactly as
/// it was written, so `https://…`, `s3://…`, an identifier that only looks
/// like one of the provider's URLs, and ordinary words reach the child
/// untouched. A bare scheme root (`local://`), or one followed by words
/// (`skill:// external command`), is far likelier a search pattern or message
/// text than a path, so it stays literal too, as does a URL with words after
/// it (`local://12.log shows the failure`) unless a file has exactly that name.
async fn host_arg(fs: &omp_vfs::Fs, arg: &BStr) -> Option<BString> {
	let text = arg.to_str().ok()?;
	let (lead, url) = text.split_at(url_start(text)?);
	if names_nothing(url) {
		return None;
	}
	let host = host_path(fs, Path::new(url)).await.ok()??;
	if url.contains(char::is_whitespace) && std::fs::symlink_metadata(&host).is_err() {
		return None;
	}
	let mut rewritten = BString::from(lead);
	rewritten.extend_from_slice(&path_bytes(&host));
	Some(rewritten)
}

/// Where the URL `text` hands a program starts: at its beginning, or after
/// what attaches it to an option: a name and `=` (`--index=skill://x/data`,
/// `if=local://in`), a short option letter (`-olocal://out`), and then an `@`
/// that says "the contents of" (`@local://body.json`, `body=@local://b.md`,
/// `-d@local://b.json`).
///
/// Only an option name may carry an attached URL. A URL of its own that
/// happens to embed one in a query string (`https://host/cb?next=local://x`)
/// is one opaque string to the program receiving it.
fn url_start(text: &str) -> Option<usize> {
	if !text.contains("://") {
		return None;
	}
	let url_at = |at: usize| omp_vfs::is_virtual_path(Path::new(&text[at..]));
	if url_at(0) {
		return Some(0);
	}
	let bytes = text.as_bytes();
	let mut at = match text.split_once('=') {
		Some((name, _)) if !name.contains("://") => name.len() + 1,
		_ if bytes.first() == Some(&b'-') && bytes.get(1).is_some_and(u8::is_ascii_alphabetic) => 2,
		_ => 0,
	};
	if bytes.get(at) == Some(&b'@') {
		at += 1;
	}
	url_at(at).then_some(at)
}

/// Whether `text` is a URL naming nothing below its scheme: a bare root
/// (`local://`) or a root followed by whitespace (`skill:// some words`).
fn names_nothing(text: &str) -> bool {
	omp_vfs::url_scheme(Path::new(text)).is_some_and(|scheme| {
		let rest = text[scheme.len() + 3..].trim_start_matches('/');
		rest.trim_end_matches('/').is_empty() || rest.starts_with(char::is_whitespace)
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	fn bvec(items: &[&str]) -> Vec<BString> {
		items.iter().map(|s| BString::from(*s)).collect()
	}

	#[test]
	fn omp_argv_index_matches_only_program_or_wrapped_command() {
		for non_omp in [
			&["grep", "omp", "local://out.txt"][..],
			&["nice", "-n", "5", "grep", "omp", "local://out.txt"][..],
			&["npx", "--cache", "omp", "eslint", "local://app.ts"][..],
			&["npx", "-p", "omp", "eslint", "local://app.ts"][..],
			&["npx", "-c", "omp read local://out.txt"][..],
			&["env", "-u", "omp", "grep", "x", "local://out.txt"][..],
			&["env", "--", "-flag=/opt/omp", "grep", "x", "local://out.txt"][..],
			&["env", "-", "tool.name=/opt/omp", "grep", "x", "local://out.txt"][..],
			&["timeout", "30", "grep", "omp", "local://out.txt"][..],
			&["command", "-v", "omp", "local://out.txt"][..],
			// The value of `--max-args`, spelled as an unambiguous prefix.
			&["xargs", "--max-a", "omp", "grep", "local://out.txt"][..],
			&["npm", "exec", "-c", "omp read local://out.txt"][..],
			&["npm", "install", "omp", "local://out.txt"][..],
			&["setsid", "grep", "omp", "local://out.txt"][..],
			&["uv", "run", "-m", "omp", "local://out.txt"][..],
			&["ssh", "host", "omp", "read", "local://out.txt"][..],
			&["env", "-S", "grep", "omp", "local://out.txt"][..],
			&["nice", "/opt/My Tools/grep", "omp", "local://out.txt"][..],
			&["env", "-S", "/opt/My Tools/omp", "read", "local://out.txt"][..],
		] {
			let args = bvec(non_omp);
			assert_eq!(
				omp_argv_index(args[0].as_bytes(), &args),
				None,
				"expected None for {non_omp:?}"
			);
		}

		for (omp_cmd, expected_at) in [
			(&["omp", "read", "local://out.txt"][..], 0),
			(&["/usr/local/bin/omp", "read", "local://out.txt"][..], 0),
			(&["nice", "-n", "5", "omp", "read", "local://out.txt"][..], 3),
			(&["nice", "-10", "omp", "read", "local://out.txt"][..], 2),
			(&["sudo", "-u", "root", "FOO=bar", "nice", "omp", "read", "local://out.txt"][..], 5),
			(&["/usr/bin/env", "-C", "local://dir", "omp", "--version"][..], 3),
			(&["/usr/bin/env", "-", "FOO=local://a", "omp", "read", "local://out.txt"][..], 3),
			// An unambiguous long option's value is not the command either.
			(&["env", "--un", "FOO", "omp", "read", "local://out.txt"][..], 3),
			(&["/usr/bin/env", "--unset", "FOO", "-i", "omp", "read", "local://out.txt"][..], 4),
			(&["npx", "--loglevel", "warn", "omp", "read", "local://out.txt"][..], 3),
			(&["bunx", "--minimum-release-age", "86400", "omp", "read", "local://out.txt"][..], 3),
			(&["bun", "x", "--bun", "omp", "read", "local://out.txt"][..], 3),
			(&["npx", "--script-shell", "/bin/bash", "omp", "read", "local://out.txt"][..], 3),
			(&["timeout", "-k", "5", "30", "omp", "read", "local://out.txt"][..], 4),
			(&["nohup", "omp", "read", "local://out.txt"][..], 1),
			(&["setsid", "omp", "read", "local://out.txt"][..], 1),
			(&["time", "FOO=bar", "omp", "read", "local://out.txt"][..], 2),
			(&["stdbuf", "-oL", "omp", "read", "local://out.txt"][..], 2),
			(&["xargs", "-a", "local://list", "omp", "read", "local://out.txt"][..], 3),
			(&["xargs", "--max-ar", "1", "omp", "read", "local://out.txt"][..], 3),
			(&["/usr/bin/xargs", "-E", "STOP", "omp", "read", "local://out.txt"][..], 3),
			(&["xargs", "-e", "omp", "read", "local://out.txt"][..], 2),
			(&["xargs", "--eof=STOP", "omp", "read", "local://out.txt"][..], 2),
			(&["xargs", "--process-slot-var", "SLOT", "omp", "read", "local://out.txt"][..], 3),
			(&["xargs", "--process-sl", "SLOT", "omp", "read", "local://out.txt"][..], 3),
			(&["npm", "exec", "--", "omp", "read", "local://out.txt"][..], 3),
			(&["npm", "--loglevel", "warn", "x", "--yes", "omp", "read", "local://out.txt"][..], 5),
			(&["ifne", "omp", "read", "local://out.txt"][..], 1),
			(&["uv", "run", "-w", "requests", "omp", "read", "local://out.txt"][..], 4),
			(&["env", "-S", "omp", "read", "local://out.txt"][..], 2),
			(&["env", "--split-string", "omp", "read", "local://out.txt"][..], 2),
			(&["env", "-Somp", "read", "local://out.txt"][..], 1),
			(&["env", "--split-string=omp", "read", "local://out.txt"][..], 1),
			(&["nice", "/opt/My Tools/omp", "read", "local://out.txt"][..], 1),
			(&["nice", "-n", "5", "/opt/My Tools/omp", "read", "local://out.txt"][..], 3),
			(&["env", "-S", "omp read local://out.txt"][..], 2),
			(&["env", "--split-string=omp read local://out.txt"][..], 1),
		] {
			let args = bvec(omp_cmd);
			assert_eq!(
				omp_argv_index(args[0].as_bytes(), &args),
				Some(expected_at),
				"expected Some({expected_at}) for {omp_cmd:?}"
			);
		}
	}

	#[test]
	fn omp_argv_index_walks_from_the_file_that_runs_not_its_argv0() {
		// `exec -a display-name /usr/bin/env omp …`, `exec -l env omp …`.
		for argv0 in ["display-name", "-env"] {
			let args = bvec(&[argv0, "omp", "read", "skill://tdd"]);
			assert_eq!(omp_argv_index(b"/usr/bin/env", &args), Some(1), "{argv0}");
		}
		// `exec -a env grep omp …` runs `grep`.
		let args = bvec(&["env", "omp", "read", "local://out.txt"]);
		assert_eq!(omp_argv_index(b"/usr/bin/grep", &args), None);
	}
}
