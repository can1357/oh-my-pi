//! Native CSPRNG, FIPS 180-4 SHA-1/256/384/512 digests, RFC 2104 HMAC, and
//! bounded `flate2` gzip/deflate compression/decompression for `omp-v8-eval`.

use std::io::{self, Read, Write};

use flate2::{
	Compression,
	read::{DeflateDecoder, GzDecoder, ZlibDecoder},
	write::{DeflateEncoder, GzEncoder, ZlibEncoder},
};

#[allow(
	clippy::unnecessary_wraps,
	reason = "Linux/Windows CSPRNG paths return Result errors while macOS arc4random_buf is \
	          infallible"
)]
pub fn fill_os_random(buf: &mut [u8]) -> Result<(), &'static str> {
	#[cfg(target_os = "macos")]
	{
		// SAFETY: `arc4random_buf` fills `buf.len()` bytes of valid writable
		// memory.
		unsafe { libc::arc4random_buf(buf.as_mut_ptr().cast(), buf.len()) };
		Ok(())
	}
	#[cfg(target_os = "linux")]
	{
		let mut offset = 0;
		while offset < buf.len() {
			// SAFETY: `getrandom(2)` is allowlisted in `sandbox/linux.rs` and
			// writes at most `buf.len() - offset` bytes into `buf[offset..]`.
			let n = unsafe {
				libc::syscall(
					libc::SYS_getrandom,
					buf.as_mut_ptr().add(offset).cast::<std::ffi::c_void>(),
					buf.len() - offset,
					0u32,
				)
			};
			if n < 0 {
				let err = io::Error::last_os_error();
				if err.kind() == io::ErrorKind::Interrupted {
					continue;
				}
				return Err("getrandom failed");
			}
			offset += n as usize;
		}
		Ok(())
	}
	#[cfg(windows)]
	{
		use windows_sys::Win32::Security::Cryptography::{
			BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
		};
		let len = u32::try_from(buf.len()).map_err(|_| "random buffer too large")?;
		// SAFETY: `BCryptGenRandom` with `BCRYPT_USE_SYSTEM_PREFERRED_RNG` fills
		// `len` bytes of valid writable memory.
		let status = unsafe {
			BCryptGenRandom(
				std::ptr::null_mut(),
				buf.as_mut_ptr(),
				len,
				BCRYPT_USE_SYSTEM_PREFERRED_RNG,
			)
		};
		if status < 0 {
			return Err("BCryptGenRandom failed");
		}
		Ok(())
	}
	#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
	{
		let _ = buf;
		Err("OS CSPRNG is not supported on this platform")
	}
}

#[derive(Clone, Copy)]
pub enum HashAlg {
	Sha1,
	Sha256,
	Sha384,
	Sha512,
}

impl HashAlg {
	pub fn parse(name: &str) -> Option<Self> {
		match name.trim().to_ascii_uppercase().as_str() {
			"SHA-1" | "SHA1" => Some(Self::Sha1),
			"SHA-256" | "SHA256" => Some(Self::Sha256),
			"SHA-384" | "SHA384" => Some(Self::Sha384),
			"SHA-512" | "SHA512" => Some(Self::Sha512),
			_ => None,
		}
	}

	const fn block_size(self) -> usize {
		match self {
			Self::Sha1 | Self::Sha256 => 64,
			Self::Sha384 | Self::Sha512 => 128,
		}
	}
}

pub fn hash_digest(alg: HashAlg, data: &[u8]) -> Vec<u8> {
	match alg {
		HashAlg::Sha1 => sha1_digest(data).to_vec(),
		HashAlg::Sha256 => sha256_digest(data).to_vec(),
		HashAlg::Sha384 => sha512_family(data, true)[..48].to_vec(),
		HashAlg::Sha512 => sha512_family(data, false).to_vec(),
	}
}

pub fn hmac_digest(alg: HashAlg, key: &[u8], data: &[u8]) -> Vec<u8> {
	let block_size = alg.block_size();
	let mut key_block = vec![0u8; block_size];
	if key.len() > block_size {
		let hashed = hash_digest(alg, key);
		key_block[..hashed.len()].copy_from_slice(&hashed);
	} else {
		key_block[..key.len()].copy_from_slice(key);
	}
	let mut inner = Vec::with_capacity(block_size + data.len());
	for &b in &key_block {
		inner.push(b ^ 0x36);
	}
	inner.extend_from_slice(data);
	let inner_hash = hash_digest(alg, &inner);

	let mut outer = Vec::with_capacity(block_size + inner_hash.len());
	for &b in &key_block {
		outer.push(b ^ 0x5c);
	}
	outer.extend_from_slice(&inner_hash);
	hash_digest(alg, &outer)
}

#[allow(clippy::many_single_char_names, reason = "FIPS 180-4 SHA-1 working variables (a..e, w)")]
fn sha1_digest(data: &[u8]) -> [u8; 20] {
	let mut h: [u32; 5] = [0x6745_2301, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476, 0xc3d2_e1f0];
	let bit_len = (data.len() as u64).wrapping_mul(8);
	let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
	padded.extend_from_slice(data);
	padded.push(0x80);
	while padded.len() % 64 != 56 {
		padded.push(0);
	}
	padded.extend_from_slice(&bit_len.to_be_bytes());

	for chunk in padded.as_chunks::<64>().0 {
		let mut w = [0u32; 80];
		for i in 0..16 {
			w[i] = u32::from_be_bytes([
				chunk[i * 4],
				chunk[i * 4 + 1],
				chunk[i * 4 + 2],
				chunk[i * 4 + 3],
			]);
		}
		for i in 16..80 {
			w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
		}
		let [mut a, mut b, mut c, mut d, mut e] = h;
		for (i, &wi) in w.iter().enumerate() {
			let (f, k) = match i {
				0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999u32),
				20..=39 => (b ^ c ^ d, 0x6ed9_eba1u32),
				40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc_u32),
				_ => (b ^ c ^ d, 0xca62_c1d6u32),
			};
			let temp = a
				.rotate_left(5)
				.wrapping_add(f)
				.wrapping_add(e)
				.wrapping_add(k)
				.wrapping_add(wi);
			e = d;
			d = c;
			c = b.rotate_left(30);
			b = a;
			a = temp;
		}
		for (dst, add) in h.iter_mut().zip([a, b, c, d, e]) {
			*dst = dst.wrapping_add(add);
		}
	}
	let mut out = [0u8; 20];
	for (dst, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(h) {
		dst.copy_from_slice(&word.to_be_bytes());
	}
	out
}

#[allow(clippy::many_single_char_names, reason = "FIPS 180-4 SHA-256 working variables (a..h, w)")]
fn sha256_digest(data: &[u8]) -> [u8; 32] {
	const K: [u32; 64] = [
		0x428a_2f98,
		0x7137_4491,
		0xb5c0_fbcf,
		0xe9b5_dba5,
		0x3956_c25b,
		0x59f1_11f1,
		0x923f_82a4,
		0xab1c_5ed5,
		0xd807_aa98,
		0x1283_5b01,
		0x2431_85be,
		0x550c_7dc3,
		0x72be_5d74,
		0x80de_b1fe,
		0x9bdc_06a7,
		0xc19b_f174,
		0xe49b_69c1,
		0xefbe_4786,
		0x0fc1_9dc6,
		0x240c_a1cc,
		0x2de9_2c6f,
		0x4a74_84aa,
		0x5cb0_a9dc,
		0x76f9_88da,
		0x983e_5152,
		0xa831_c66d,
		0xb003_27c8,
		0xbf59_7fc7,
		0xc6e0_0bf3,
		0xd5a7_9147,
		0x06ca_6351,
		0x1429_2967,
		0x27b7_0a85,
		0x2e1b_2138,
		0x4d2c_6dfc,
		0x5338_0d13,
		0x650a_7354,
		0x766a_0abb,
		0x81c2_c92e,
		0x9272_2c85,
		0xa2bf_e8a1,
		0xa81a_664b,
		0xc24b_8b70,
		0xc76c_51a3,
		0xd192_e819,
		0xd699_0624,
		0xf40e_3585,
		0x106a_a070,
		0x19a4_c116,
		0x1e37_6c08,
		0x2748_774c,
		0x34b0_bcb5,
		0x391c_0cb3,
		0x4ed8_aa4a,
		0x5b9c_ca4f,
		0x682e_6ff3,
		0x748f_82ee,
		0x78a5_636f,
		0x84c8_7814,
		0x8cc7_0208,
		0x90be_fffa,
		0xa450_6ceb,
		0xbef9_a3f7,
		0xc671_78f2,
	];
	let mut h: [u32; 8] = [
		0x6a09_e667,
		0xbb67_ae85,
		0x3c6e_f372,
		0xa54f_f53a,
		0x510e_527f,
		0x9b05_688c,
		0x1f83_d9ab,
		0x5be0_cd19,
	];
	let bit_len = (data.len() as u64).wrapping_mul(8);
	let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
	padded.extend_from_slice(data);
	padded.push(0x80);
	while padded.len() % 64 != 56 {
		padded.push(0);
	}
	padded.extend_from_slice(&bit_len.to_be_bytes());

	for chunk in padded.as_chunks::<64>().0 {
		let mut w = [0u32; 64];
		for i in 0..16 {
			w[i] = u32::from_be_bytes([
				chunk[i * 4],
				chunk[i * 4 + 1],
				chunk[i * 4 + 2],
				chunk[i * 4 + 3],
			]);
		}
		for i in 16..64 {
			let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
			let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
			w[i] = w[i - 16]
				.wrapping_add(s0)
				.wrapping_add(w[i - 7])
				.wrapping_add(s1);
		}
		let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
		for i in 0..64 {
			let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
			let ch = (e & f) ^ ((!e) & g);
			let temp1 = hh
				.wrapping_add(s1)
				.wrapping_add(ch)
				.wrapping_add(K[i])
				.wrapping_add(w[i]);
			let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
			let maj = (a & b) ^ (a & c) ^ (b & c);
			let temp2 = s0.wrapping_add(maj);
			hh = g;
			g = f;
			f = e;
			e = d.wrapping_add(temp1);
			d = c;
			c = b;
			b = a;
			a = temp1.wrapping_add(temp2);
		}
		for (dst, add) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
			*dst = dst.wrapping_add(add);
		}
	}
	let mut out = [0u8; 32];
	for (dst, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(h) {
		dst.copy_from_slice(&word.to_be_bytes());
	}
	out
}

#[allow(
	clippy::many_single_char_names,
	reason = "FIPS 180-4 SHA-384/SHA-512 working variables (a..h, w)"
)]
fn sha512_family(data: &[u8], sha384: bool) -> [u8; 64] {
	const K: [u64; 80] = [
		0x428a_2f98_d728_ae22,
		0x7137_4491_23ef_65cd,
		0xb5c0_fbcf_ec4d_3b2f,
		0xe9b5_dba5_8189_dbbc,
		0x3956_c25b_f348_b538,
		0x59f1_11f1_b605_d019,
		0x923f_82a4_af19_4f9b,
		0xab1c_5ed5_da6d_8118,
		0xd807_aa98_a303_0242,
		0x1283_5b01_4570_6fbe,
		0x2431_85be_4ee4_b28c,
		0x550c_7dc3_d5ff_b4e2,
		0x72be_5d74_f27b_896f,
		0x80de_b1fe_3b16_96b1,
		0x9bdc_06a7_25c7_1235,
		0xc19b_f174_cf69_2694,
		0xe49b_69c1_9ef1_4ad2,
		0xefbe_4786_384f_25e3,
		0x0fc1_9dc6_8b8c_d5b5,
		0x240c_a1cc_77ac_9c65,
		0x2de9_2c6f_592b_0275,
		0x4a74_84aa_6ea6_e483,
		0x5cb0_a9dc_bd41_fbd4,
		0x76f9_88da_8311_53b5,
		0x983e_5152_ee66_dfab,
		0xa831_c66d_2db4_3210,
		0xb003_27c8_98fb_213f,
		0xbf59_7fc7_beef_0ee4,
		0xc6e0_0bf3_3da8_8fc2,
		0xd5a7_9147_930a_a725,
		0x06ca_6351_e003_826f,
		0x1429_2967_0a0e_6e70,
		0x27b7_0a85_46d2_2ffc,
		0x2e1b_2138_5c26_c926,
		0x4d2c_6dfc_5ac4_2aed,
		0x5338_0d13_9d95_b3df,
		0x650a_7354_8baf_63de,
		0x766a_0abb_3c77_b2a8,
		0x81c2_c92e_47ed_aee6,
		0x9272_2c85_1482_353b,
		0xa2bf_e8a1_4cf1_0364,
		0xa81a_664b_bc42_3001,
		0xc24b_8b70_d0f8_9791,
		0xc76c_51a3_0654_be30,
		0xd192_e819_d6ef_5218,
		0xd699_0624_5565_a910,
		0xf40e_3585_5771_202a,
		0x106a_a070_32bb_d1b8,
		0x19a4_c116_b8d2_d0c8,
		0x1e37_6c08_5141_ab53,
		0x2748_774c_df8e_eb99,
		0x34b0_bcb5_e19b_48a8,
		0x391c_0cb3_c5c9_5a63,
		0x4ed8_aa4a_e341_8acb,
		0x5b9c_ca4f_7763_e373,
		0x682e_6ff3_d6b2_b8a3,
		0x748f_82ee_5def_b2fc,
		0x78a5_636f_4317_2f60,
		0x84c8_7814_a1f0_ab72,
		0x8cc7_0208_1a64_39ec,
		0x90be_fffa_2363_1e28,
		0xa450_6ceb_de82_bde9,
		0xbef9_a3f7_b2c6_7915,
		0xc671_78f2_e372_532b,
		0xca27_3ece_ea26_619c,
		0xd186_b8c7_21c0_c207,
		0xeada_7dd6_cde0_eb1e,
		0xf57d_4f7f_ee6e_d178,
		0x06f0_67aa_7217_6fba,
		0x0a63_7dc5_a2c8_98a6,
		0x113f_9804_bef9_0dae,
		0x1b71_0b35_131c_471b,
		0x28db_77f5_2304_7d84,
		0x32ca_ab7b_40c7_2493,
		0x3c9e_be0a_15c9_bebc,
		0x431d_67c4_9c10_0d4c,
		0x4cc5_d4be_cb3e_42b6,
		0x597f_299c_fc65_7e2a,
		0x5fcb_6fab_3ad6_faec,
		0x6c44_198c_4a47_5817,
	];
	let mut h: [u64; 8] = if sha384 {
		[
			0xcbbb_9d5d_c105_9ed8,
			0x629a_292a_367c_d507,
			0x9159_015a_3070_dd17,
			0x152f_ecd8_f70e_5939,
			0x6733_2667_ffc0_0b31,
			0x8eb4_4a87_6858_1511,
			0xdb0c_2e0d_64f9_8fa7,
			0x47b5_481d_befa_4fa4,
		]
	} else {
		[
			0x6a09_e667_f3bc_c908,
			0xbb67_ae85_84ca_a73b,
			0x3c6e_f372_fe94_f82b,
			0xa54f_f53a_5f1d_36f1,
			0x510e_527f_ade6_82d1,
			0x9b05_688c_2b3e_6c1f,
			0x1f83_d9ab_fb41_bd6b,
			0x5be0_cd19_137e_2179,
		]
	};
	let bit_len = (data.len() as u128).wrapping_mul(8);
	let mut padded = Vec::with_capacity((data.len() + 17).div_ceil(128) * 128);
	padded.extend_from_slice(data);
	padded.push(0x80);
	while padded.len() % 128 != 112 {
		padded.push(0);
	}
	padded.extend_from_slice(&bit_len.to_be_bytes());

	for chunk in padded.as_chunks::<128>().0 {
		let mut w = [0u64; 80];
		for i in 0..16 {
			w[i] = u64::from_be_bytes([
				chunk[i * 8],
				chunk[i * 8 + 1],
				chunk[i * 8 + 2],
				chunk[i * 8 + 3],
				chunk[i * 8 + 4],
				chunk[i * 8 + 5],
				chunk[i * 8 + 6],
				chunk[i * 8 + 7],
			]);
		}
		for i in 16..80 {
			let s0 = w[i - 15].rotate_right(1) ^ w[i - 15].rotate_right(8) ^ (w[i - 15] >> 7);
			let s1 = w[i - 2].rotate_right(19) ^ w[i - 2].rotate_right(61) ^ (w[i - 2] >> 6);
			w[i] = w[i - 16]
				.wrapping_add(s0)
				.wrapping_add(w[i - 7])
				.wrapping_add(s1);
		}
		let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
		for i in 0..80 {
			let s1 = e.rotate_right(14) ^ e.rotate_right(18) ^ e.rotate_right(41);
			let ch = (e & f) ^ ((!e) & g);
			let temp1 = hh
				.wrapping_add(s1)
				.wrapping_add(ch)
				.wrapping_add(K[i])
				.wrapping_add(w[i]);
			let s0 = a.rotate_right(28) ^ a.rotate_right(34) ^ a.rotate_right(39);
			let maj = (a & b) ^ (a & c) ^ (b & c);
			let temp2 = s0.wrapping_add(maj);
			hh = g;
			g = f;
			f = e;
			e = d.wrapping_add(temp1);
			d = c;
			c = b;
			b = a;
			a = temp1.wrapping_add(temp2);
		}
		for (dst, add) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
			*dst = dst.wrapping_add(add);
		}
	}
	let mut out = [0u8; 64];
	for (dst, word) in out.as_chunks_mut::<8>().0.iter_mut().zip(h) {
		dst.copy_from_slice(&word.to_be_bytes());
	}
	out
}

pub enum ZlibError {
	Range(&'static str),
	Type(String),
}

struct BoundedSink {
	buf: Vec<u8>,
	max: usize,
}

impl Write for BoundedSink {
	fn write(&mut self, data: &[u8]) -> io::Result<usize> {
		if self.buf.len().saturating_add(data.len()) > self.max {
			return Err(io::Error::other("output exceeds V8 memory limit"));
		}
		self.buf.extend_from_slice(data);
		Ok(data.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

pub fn zlib_compress(format: &str, data: &[u8], max_out: usize) -> Result<Vec<u8>, ZlibError> {
	let sink = BoundedSink { buf: Vec::new(), max: max_out };
	let res = match format {
		"gzip" => {
			let mut enc = GzEncoder::new(sink, Compression::default());
			enc.write_all(data).and_then(|()| enc.finish())
		},
		"deflate" => {
			let mut enc = ZlibEncoder::new(sink, Compression::default());
			enc.write_all(data).and_then(|()| enc.finish())
		},
		"deflate-raw" => {
			let mut enc = DeflateEncoder::new(sink, Compression::default());
			enc.write_all(data).and_then(|()| enc.finish())
		},
		_ => return Err(ZlibError::Type(format!("Unsupported compression format: {format}"))),
	};
	match res {
		Ok(s) => Ok(s.buf),
		Err(err) if err.to_string().contains("V8 memory limit") => {
			Err(ZlibError::Range("Compressed output exceeds V8 memory limit"))
		},
		Err(err) => Err(ZlibError::Type(format!("Compression failed: {err}"))),
	}
}

fn read_bounded<R: Read>(mut reader: R, max_out: usize) -> Result<Vec<u8>, ZlibError> {
	let mut out = Vec::new();
	let mut chunk = [0u8; 8192];
	loop {
		let n = reader
			.read(&mut chunk)
			.map_err(|err| ZlibError::Type(format!("Decompression failed: {err}")))?;
		if n == 0 {
			return Ok(out);
		}
		if out.len().saturating_add(n) > max_out {
			return Err(ZlibError::Range("Decompressed output exceeds V8 memory limit"));
		}
		out.extend_from_slice(&chunk[..n]);
	}
}

pub fn zlib_decompress(format: &str, data: &[u8], max_out: usize) -> Result<Vec<u8>, ZlibError> {
	match format {
		"gzip" => read_bounded(GzDecoder::new(data), max_out),
		"deflate" => read_bounded(ZlibDecoder::new(data), max_out),
		"deflate-raw" => read_bounded(DeflateDecoder::new(data), max_out),
		_ => Err(ZlibError::Type(format!("Unsupported decompression format: {format}"))),
	}
}
