//! Generates a trimmed ICU common-data package (`icudt_minimal.dat`) and
//! matching `icudt<N>_dat` symbol override from `librusty_v8.a` at build time,
//! avoiding a committed multi-megabyte binary blob and automatically tracking
//! ICU major version bumps when `v8` rolls.

use std::{
	env, fs,
	io::{self, Read},
	path::{Path, PathBuf},
	thread,
	time::{Duration, Instant},
};

use flate2::read::GzDecoder;
use object::read::archive::ArchiveFile;

fn env_truthy(name: &str) -> bool {
	env::var(name).is_ok_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"))
}

fn main() {
	println!("cargo:rerun-if-env-changed=RUSTY_V8_ARCHIVE");
	println!("cargo:rerun-if-env-changed=RUSTY_V8_SKIP_DOWNLOAD");
	println!("cargo:rerun-if-env-changed=DOCS_RS");
	println!("cargo:rerun-if-changed=build.rs");

	let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR not set"));
	let target = env::var("TARGET").expect("TARGET not set");

	let archive = if let Some(explicit) = find_explicit_v8_archive(&target) {
		explicit
	} else if (env_truthy("RUSTY_V8_SKIP_DOWNLOAD") || env::var_os("DOCS_RS").is_some())
		&& find_cargo_v8_archive(&out_dir).is_none()
	{
		fs::write(
			out_dir.join("icudt_override.rs"),
			"// ICU override skipped because RUSTY_V8_SKIP_DOWNLOAD or DOCS_RS is set.\n",
		)
		.expect("failed to write icudt_override.rs");
		return;
	} else {
		wait_for_v8_archive(&out_dir)
			.expect("could not locate librusty_v8 archive to extract minimal ICU data")
	};
	println!("cargo:rerun-if-changed={}", archive.display());

	let icu_obj = extract_icudata_object(&archive)
		.expect("could not extract icudtl_dat object from librusty_v8 archive");
	let (major_version, minimal_dat) =
		trim_icu_common_data(&icu_obj).expect("failed to repack minimal ICU data");

	fs::write(out_dir.join("icudt_minimal.dat"), &minimal_dat)
		.expect("failed to write icudt_minimal.dat");

	let len = minimal_dat.len();
	let rs_src = format!(
		"#[repr(C, align(16))]\npub struct AlignedIcuData(pub [u8; \
		 {len}]);\n#[allow(non_upper_case_globals, reason = \"must match ICU C symbol name \
		 icudt{major_version}_dat\")]\n#[unsafe(no_mangle)]\n#[used]\npub static \
		 icudt{major_version}_dat: AlignedIcuData \
		 =\n\tAlignedIcuData(*include_bytes!(concat!(env!(\"OUT_DIR\"), \"/icudt_minimal.dat\")));\n"
	);
	fs::write(out_dir.join("icudt_override.rs"), rs_src).expect("failed to write icudt_override.rs");
}

fn find_explicit_v8_archive(target: &str) -> Option<PathBuf> {
	// Bazel / custom archive via RUSTY_V8_ARCHIVE (file or directory).
	let raw = env::var_os("RUSTY_V8_ARCHIVE")?;
	let p = PathBuf::from(raw);
	if p.is_file() {
		return Some(p);
	}
	if p.is_dir() {
		for name in [
			format!("librusty_v8_release_{target}.a"),
			format!("librusty_v8_release_{target}.a.gz"),
			format!("rusty_v8_release_{target}.lib"),
			format!("rusty_v8_release_{target}.lib.gz"),
		] {
			let c = p.join(name);
			if c.is_file() {
				return Some(c);
			}
		}
	}
	None
}

fn find_cargo_v8_archive(out_dir: &Path) -> Option<PathBuf> {
	// Cargo: v8's build.rs places the unpacked archive under `gn_out/obj/` in
	// the profile build directory (2 or 3 ancestors above `OUT_DIR` depending
	// on Cargo's build-dir layout).
	for ancestor in out_dir.ancestors().skip(1).take(4) {
		for name in ["librusty_v8.a", "rusty_v8.lib"] {
			let p = ancestor.join("gn_out").join("obj").join(name);
			if p.is_file() {
				return Some(p);
			}
		}
	}
	None
}

fn is_v8_build_locked(out_dir: &Path) -> bool {
	for ancestor in out_dir.ancestors().skip(1).take(4) {
		for lock_path in [ancestor.join("v8.fslock"), ancestor.join("v8").join("v8.fslock")] {
			if let Ok(file) = fs::File::open(&lock_path) {
				match file.try_lock_shared() {
					Ok(()) => drop(file),
					Err(fs::TryLockError::WouldBlock) => return true,
					Err(_) => {},
				}
			}
		}
	}
	false
}

fn wait_for_v8_archive(out_dir: &Path) -> Option<PathBuf> {
	// `v8` has no `links` key in Cargo.toml, so Cargo runs `omp-v8-eval`'s
	// build script concurrently with `v8`'s build script (which also waits on
	// `bindgen` compilation). Poll until `v8` releases `v8.fslock` and
	// atomically renames the archive into `gn_out/obj/` without pulling `v8`
	// into `[build-dependencies]` (which would break cross-builds/Bazel and link
	// `librusty_v8.a` into the build script binary).
	let deadline = Instant::now() + Duration::from_secs(600);
	let mut saw_lock = false;
	let mut unlocked_without_archive: Option<Instant> = None;

	loop {
		let locked = is_v8_build_locked(out_dir);
		if locked {
			saw_lock = true;
			unlocked_without_archive = None;
		} else if let Some(archive) = find_cargo_v8_archive(out_dir) {
			let staging =
				archive.with_extension("part").exists() || archive.with_extension("tmp").exists();
			if !staging {
				return Some(archive);
			}
		} else if saw_lock {
			let since = *unlocked_without_archive.get_or_insert_with(Instant::now);
			if since.elapsed() >= Duration::from_secs(2) {
				return None;
			}
		}

		if Instant::now() >= deadline {
			return None;
		}
		thread::sleep(Duration::from_millis(100));
	}
}

fn extract_icudata_object(archive_path: &Path) -> io::Result<Vec<u8>> {
	let bytes = if archive_path.extension().and_then(|e| e.to_str()) == Some("gz") {
		let mut buf = Vec::new();
		GzDecoder::new(fs::File::open(archive_path)?).read_to_end(&mut buf)?;
		buf
	} else {
		fs::read(archive_path)?
	};

	let archive = ArchiveFile::parse(bytes.as_slice())
		.map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
	for member in archive.members() {
		let member = member.map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
		if std::str::from_utf8(member.name()).is_ok_and(|n| n.contains("icudtl_dat")) {
			let data = member
				.data(bytes.as_slice())
				.map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
			return Ok(data.to_vec());
		}
	}

	Err(io::Error::new(io::ErrorKind::NotFound, "icudtl_dat member not found in archive"))
}

fn trim_icu_common_data(obj: &[u8]) -> Result<(u32, Vec<u8>), String> {
	// Locate ICU DataHeader: [u16 header_size][0xda, 0x27] ... "CmnD" at +12.
	let start = (2..obj.len().saturating_sub(16))
		.find(|&i| obj[i] == 0xda && obj[i + 1] == 0x27 && &obj[i + 10..i + 14] == b"CmnD")
		.map(|i| i - 2)
		.ok_or("ICU CmnD header not found in icudtl_dat object")?;
	let dat = &obj[start..];
	let header_size = u16::from_le_bytes([dat[0], dat[1]]) as usize;
	let header = &dat[..header_size];
	let body = &dat[header_size..];

	let count = u32::from_le_bytes(body[0..4].try_into().unwrap()) as usize;
	let mut entries: Vec<(usize, &str)> = Vec::with_capacity(count);
	for idx in 0..count {
		let base = 4 + idx * 8;
		let name_off = u32::from_le_bytes(body[base..base + 4].try_into().unwrap()) as usize;
		let data_off = u32::from_le_bytes(body[base + 4..base + 8].try_into().unwrap()) as usize;
		let name = std::ffi::CStr::from_bytes_until_nul(&body[name_off..])
			.map_err(|_| "unterminated ICU TOC name")?
			.to_str()
			.map_err(|_| "non-ascii ICU TOC name")?;
		entries.push((data_off, name));
	}
	entries.sort_by_key(|(off, _)| *off);

	let prefix = entries
		.first()
		.and_then(|(_, n)| n.split('/').next())
		.ok_or("empty ICU TOC")?;
	let major_version: u32 = prefix
		.strip_prefix("icudt")
		.and_then(|s| s.strip_suffix('l'))
		.ok_or_else(|| format!("unexpected ICU package prefix: {prefix}"))?
		.parse()
		.map_err(|_| format!("invalid ICU major version in {prefix}"))?;

	let mut kept: Vec<(&str, &[u8])> = Vec::new();
	for (idx, &(off, name)) in entries.iter().enumerate() {
		let next_off = if idx + 1 < entries.len() {
			entries[idx + 1].0
		} else {
			body.len()
		};
		let Some((_, rel)) = name.split_once('/') else {
			continue;
		};
		if should_keep_icu_item(rel) {
			kept.push((name, &body[off..next_off]));
		}
	}

	// ICU binary-searches the TOC by ASCII name.
	kept.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));

	let toc_size = 4 + kept.len() * 8;
	let mut names_buf = Vec::new();
	let mut name_offsets = Vec::with_capacity(kept.len());
	for (name, _) in &kept {
		name_offsets.push((toc_size + names_buf.len()) as u32);
		names_buf.extend_from_slice(name.as_bytes());
		names_buf.push(0);
	}
	names_buf.resize((toc_size + names_buf.len()).next_multiple_of(16) - toc_size, 0);

	let base_data_off = toc_size + names_buf.len();
	let mut data_buf = Vec::new();
	let mut data_offsets = Vec::with_capacity(kept.len());
	for (_, payload) in &kept {
		data_offsets.push((base_data_off + data_buf.len()) as u32);
		data_buf.extend_from_slice(payload);
		data_buf.resize(data_buf.len().next_multiple_of(16), 0);
	}

	let mut out = Vec::with_capacity(header.len() + toc_size + names_buf.len() + data_buf.len());
	out.extend_from_slice(header);
	out.extend_from_slice(&(kept.len() as u32).to_le_bytes());
	for (noff, doff) in name_offsets.into_iter().zip(data_offsets) {
		out.extend_from_slice(&noff.to_le_bytes());
		out.extend_from_slice(&doff.to_le_bytes());
	}
	out.extend_from_slice(&names_buf);
	out.extend_from_slice(&data_buf);
	Ok((major_version, out))
}

fn is_icu_locale_res(name: &str) -> bool {
	let Some(stem) = name.strip_suffix(".res") else {
		return false;
	};
	let (lang, rest) = match stem.split_once('_') {
		Some((l, r)) => (l, Some(r)),
		None => (stem, None),
	};
	(2..=3).contains(&lang.len())
		&& lang.bytes().all(|b| b.is_ascii_lowercase())
		&& rest.is_none_or(|r| !r.is_empty() && !r.bytes().all(|b| b.is_ascii_lowercase()))
}

#[allow(
	clippy::case_sensitive_file_extension_comparisons,
	reason = "ICU TOC entry names are always lowercase ASCII"
)]
fn should_keep_icu_item(rel: &str) -> bool {
	match rel.split_once('/') {
		None => {
			rel.ends_with(".nrm")
				|| rel.ends_with(".icu")
				|| matches!(
					rel,
					"root.res" | "en.res" | "en_US.res" | "en_001.res" | "pool.res" | "res_index.res"
				)
				|| (rel.ends_with(".res") && !is_icu_locale_res(rel))
		},
		Some(("brkitr", base)) => {
			base.ends_with(".brk") || matches!(base, "root.res" | "en.res" | "res_index.res")
		},
		Some(("curr", "supplementalData.res") | ("zone", "tzdbNames.res")) => true,
		Some(("curr" | "lang" | "region" | "zone" | "unit" | "coll", base)) => {
			base.ends_with(".nrm")
				|| base.ends_with(".icu")
				|| matches!(
					base,
					"root.res" | "en.res" | "en_US.res" | "en_001.res" | "pool.res" | "res_index.res"
				)
		},
		Some((_, base)) => base.ends_with(".nrm") || base.ends_with(".icu"),
	}
}
