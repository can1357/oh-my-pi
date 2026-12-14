//! Native CSPRNG (`getrandom`), FIPS 180-4 SHA-1/256/384/512 digests
//! (`sha1`/`sha2`), RFC 2104 HMAC (`hmac`), constant-time compare (`subtle`),
//! and bounded `flate2` gzip/deflate compression/decompression for
//! `omp-v8-eval`.

use std::io::{self, Write};

use flate2::{
	Compression,
	write::{
		DeflateDecoder as WriteDeflateDecoder, DeflateEncoder, GzDecoder as WriteGzDecoder,
		GzEncoder, ZlibDecoder as WriteZlibDecoder, ZlibEncoder,
	},
};
use hmac::{Hmac, Mac};
use sha1::{Digest, Sha1};
use sha2::{Sha256, Sha384, Sha512};
use subtle::ConstantTimeEq as _;

use crate::protocol::{BoundedWriter, LimitExceeded};

pub fn fill_os_random(buf: &mut [u8]) -> Result<(), &'static str> {
	getrandom::fill(buf).map_err(|_| "OS CSPRNG failed")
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
		let trimmed = name.trim();
		if trimmed.eq_ignore_ascii_case("sha-1") || trimmed.eq_ignore_ascii_case("sha1") {
			Some(Self::Sha1)
		} else if trimmed.eq_ignore_ascii_case("sha-256") || trimmed.eq_ignore_ascii_case("sha256") {
			Some(Self::Sha256)
		} else if trimmed.eq_ignore_ascii_case("sha-384") || trimmed.eq_ignore_ascii_case("sha384") {
			Some(Self::Sha384)
		} else if trimmed.eq_ignore_ascii_case("sha-512") || trimmed.eq_ignore_ascii_case("sha512") {
			Some(Self::Sha512)
		} else {
			None
		}
	}
}

pub fn timing_safe_equal(a: &[u8], b: &[u8]) -> bool {
	a.len() == b.len() && bool::from(a.ct_eq(b))
}

trait HasherState {
	fn update(&mut self, data: &[u8]);
	fn finalize_boxed(self: Box<Self>) -> Vec<u8>;
}

struct DigestState<D>(D);

impl<D: Digest> HasherState for DigestState<D> {
	fn update(&mut self, data: &[u8]) {
		self.0.update(data);
	}

	fn finalize_boxed(self: Box<Self>) -> Vec<u8> {
		self.0.finalize().to_vec()
	}
}

struct HmacState<M>(M);

impl<M: Mac> HasherState for HmacState<M> {
	fn update(&mut self, data: &[u8]) {
		self.0.update(data);
	}

	fn finalize_boxed(self: Box<Self>) -> Vec<u8> {
		self.0.finalize().into_bytes().to_vec()
	}
}

pub(crate) struct StreamHasher(Box<dyn HasherState>);

impl StreamHasher {
	pub fn new(alg: HashAlg, key: Option<&[u8]>) -> Self {
		let state: Box<dyn HasherState> = match key {
			None => match alg {
				HashAlg::Sha1 => Box::new(DigestState(Sha1::new())),
				HashAlg::Sha256 => Box::new(DigestState(Sha256::new())),
				HashAlg::Sha384 => Box::new(DigestState(Sha384::new())),
				HashAlg::Sha512 => Box::new(DigestState(Sha512::new())),
			},
			Some(key) => {
				macro_rules! hmac_state {
					($hash:ty) => {
						Box::new(HmacState(
							Hmac::<$hash>::new_from_slice(key).expect("HMAC accepts any key size"),
						))
					};
				}
				match alg {
					HashAlg::Sha1 => hmac_state!(Sha1),
					HashAlg::Sha256 => hmac_state!(Sha256),
					HashAlg::Sha384 => hmac_state!(Sha384),
					HashAlg::Sha512 => hmac_state!(Sha512),
				}
			},
		};
		Self(state)
	}

	pub fn update(&mut self, data: &[u8]) {
		self.0.update(data);
	}

	pub fn finalize(self) -> Vec<u8> {
		self.0.finalize_boxed()
	}
}

pub enum ZlibError {
	Range(&'static str),
	Type(String),
}

type BoundedSink = BoundedWriter<Vec<u8>>;

pub(crate) enum ZlibStream {
	GzEnc(GzEncoder<BoundedSink>),
	ZlibEnc(ZlibEncoder<BoundedSink>),
	DeflateEnc(DeflateEncoder<BoundedSink>),
	GzDec(WriteGzDecoder<BoundedSink>),
	ZlibDec(WriteZlibDecoder<BoundedSink>),
	DeflateDec(WriteDeflateDecoder<BoundedSink>),
}

fn map_stream_err(err: io::Error, compress: bool) -> ZlibError {
	if err.get_ref().is_some_and(|e| e.is::<LimitExceeded>()) {
		if compress {
			ZlibError::Range("Compressed output exceeds V8 memory limit")
		} else {
			ZlibError::Range("Decompressed output exceeds V8 memory limit")
		}
	} else if compress {
		ZlibError::Type(format!("Compression failed: {err}"))
	} else {
		ZlibError::Type(format!("Decompression failed: {err}"))
	}
}

macro_rules! dispatch_zlib {
	($self:expr, | $w:ident | $body:expr) => {
		match $self {
			ZlibStream::GzEnc($w) => $body,
			ZlibStream::ZlibEnc($w) => $body,
			ZlibStream::DeflateEnc($w) => $body,
			ZlibStream::GzDec($w) => $body,
			ZlibStream::ZlibDec($w) => $body,
			ZlibStream::DeflateDec($w) => $body,
		}
	};
}

impl ZlibStream {
	pub fn new(format: &str, compress: bool, max_total: usize) -> Result<Self, ZlibError> {
		let sink = BoundedWriter::new(Vec::new(), max_total);
		match (format, compress) {
			("gzip", true) => Ok(Self::GzEnc(GzEncoder::new(sink, Compression::default()))),
			("deflate", true) => Ok(Self::ZlibEnc(ZlibEncoder::new(sink, Compression::default()))),
			("deflate-raw", true) => {
				Ok(Self::DeflateEnc(DeflateEncoder::new(sink, Compression::default())))
			},
			("gzip", false) => Ok(Self::GzDec(WriteGzDecoder::new(sink))),
			("deflate", false) => Ok(Self::ZlibDec(WriteZlibDecoder::new(sink))),
			("deflate-raw", false) => Ok(Self::DeflateDec(WriteDeflateDecoder::new(sink))),
			_ => Err(ZlibError::Type(format!("Unsupported compression format: {format}"))),
		}
	}

	const fn is_compress(&self) -> bool {
		matches!(self, Self::GzEnc(_) | Self::ZlibEnc(_) | Self::DeflateEnc(_))
	}

	pub fn write(&mut self, data: &[u8]) -> Result<(), ZlibError> {
		let compress = self.is_compress();
		dispatch_zlib!(self, |w| w.write_all(data).map_err(|e| map_stream_err(e, compress)))
	}

	pub fn take_output(&mut self) -> Vec<u8> {
		dispatch_zlib!(self, |w| w.get_mut().take_inner())
	}

	pub fn finish(self) -> Result<Vec<u8>, ZlibError> {
		let compress = self.is_compress();
		dispatch_zlib!(self, |w| {
			w.finish()
				.map(BoundedWriter::into_inner)
				.map_err(|e| map_stream_err(e, compress))
		})
	}
}
