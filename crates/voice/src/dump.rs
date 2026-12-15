//! Opt-in WAV dumps of live audio for diagnosis.
//!
//! A [`SampleTap`] hands samples from a realtime thread to a dedicated writer
//! thread without blocking or allocating: it fills recycled fixed-capacity
//! buffers from a bounded pool and drops (and counts) samples when the writer
//! falls behind. The writer thread streams 16-bit mono PCM and finalizes the
//! WAV header when it stops.

use std::{
	fs::File,
	io::{self, BufWriter, Seek, SeekFrom, Write},
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	thread::JoinHandle,
	time::Duration,
};

/// Samples per pooled buffer; larger device periods are split.
const TAP_BUFFER_SAMPLES: usize = 4_096;
/// Pooled buffers per tap: about 2.7 s of 48 kHz audio in flight.
const TAP_BUFFERS: usize = 32;
/// How often an idle writer re-checks its stop flag.
const WRITER_POLL: Duration = Duration::from_millis(50);
const WAV_HEADER_BYTES: u32 = 44;

/// Realtime-safe producer end of a [`WavDump`].
pub struct SampleTap {
	free:    flume::Receiver<Vec<f32>>,
	filled:  flume::Sender<Vec<f32>>,
	dropped: Arc<AtomicU64>,
}

impl SampleTap {
	/// Queue samples for the writer thread. Never blocks or allocates;
	/// samples that find no free buffer are dropped and counted.
	pub fn push(&self, samples: &[f32]) {
		for chunk in samples.chunks(TAP_BUFFER_SAMPLES) {
			let Ok(mut buffer) = self.free.try_recv() else {
				self
					.dropped
					.fetch_add(chunk.len() as u64, Ordering::Relaxed);
				continue;
			};
			buffer.clear();
			buffer.extend_from_slice(chunk);
			if self.filled.try_send(buffer).is_err() {
				self
					.dropped
					.fetch_add(chunk.len() as u64, Ordering::Relaxed);
			}
		}
	}
}

/// Writer thread for one 16-bit mono WAV file. Dropping it asks the thread to
/// drain and finalize without waiting; [`WavDump::finish`] also waits.
pub struct WavDump {
	stop:   Arc<AtomicBool>,
	thread: Option<JoinHandle<()>>,
}

impl WavDump {
	/// Create `path` and start its writer thread. `dropped` counts samples
	/// the tap could not hand over or the file could not take.
	pub fn create(
		path: &Path,
		sample_rate: u32,
		dropped: Arc<AtomicU64>,
	) -> io::Result<(SampleTap, Self)> {
		let mut file = BufWriter::new(File::create(path)?);
		write_header(&mut file, sample_rate, 0)?;
		let (free_tx, free_rx) = flume::bounded(TAP_BUFFERS);
		for _ in 0..TAP_BUFFERS {
			let _ = free_tx.send(Vec::with_capacity(TAP_BUFFER_SAMPLES));
		}
		let (filled_tx, filled_rx) = flume::bounded(TAP_BUFFERS);
		let stop = Arc::new(AtomicBool::new(false));
		let writer = DumpWriter {
			file,
			sample_rate,
			filled: filled_rx,
			free: free_tx,
			stop: Arc::clone(&stop),
			dropped: Arc::clone(&dropped),
			data_bytes: 0,
			failed: false,
		};
		let thread = std::thread::Builder::new()
			.name("omp-live-audio-dump".to_owned())
			.spawn(move || writer.run())?;
		Ok((SampleTap { free: free_rx, filled: filled_tx, dropped }, Self {
			stop,
			thread: Some(thread),
		}))
	}

	/// Stop the writer, wait for it to drain queued samples and finalize the
	/// WAV header. Blocks the calling thread.
	pub fn finish(mut self) {
		self.stop.store(true, Ordering::Release);
		if let Some(thread) = self.thread.take() {
			let _ = thread.join();
		}
	}
}

impl Drop for WavDump {
	fn drop(&mut self) {
		self.stop.store(true, Ordering::Release);
	}
}

struct DumpWriter {
	file:        BufWriter<File>,
	sample_rate: u32,
	filled:      flume::Receiver<Vec<f32>>,
	free:        flume::Sender<Vec<f32>>,
	stop:        Arc<AtomicBool>,
	dropped:     Arc<AtomicU64>,
	data_bytes:  u32,
	failed:      bool,
}

impl DumpWriter {
	fn run(mut self) {
		let mut bytes = Vec::with_capacity(TAP_BUFFER_SAMPLES * 2);
		while !self.stop.load(Ordering::Acquire) {
			match self.filled.recv_timeout(WRITER_POLL) {
				Ok(buffer) => self.write(buffer, &mut bytes),
				Err(flume::RecvTimeoutError::Timeout) => {},
				Err(flume::RecvTimeoutError::Disconnected) => break,
			}
		}
		// Only what was queued at stop: a still-running producer refills
		// recycled buffers and would keep the drain going forever.
		for _ in 0..TAP_BUFFERS {
			let Ok(buffer) = self.filled.try_recv() else {
				break;
			};
			self.write(buffer, &mut bytes);
		}
		if !self.failed {
			let _ = self
				.file
				.flush()
				.and_then(|()| self.file.seek(SeekFrom::Start(0)))
				.and_then(|_| write_header(&mut self.file, self.sample_rate, self.data_bytes))
				.and_then(|()| self.file.flush());
		}
	}

	/// Append `buffer` as 16-bit PCM, then recycle it to the tap.
	fn write(&mut self, buffer: Vec<f32>, bytes: &mut Vec<u8>) {
		let len = buffer.len();
		let room = (u32::MAX - WAV_HEADER_BYTES - self.data_bytes) as usize / 2;
		if self.failed || len > room {
			self.dropped.fetch_add(len as u64, Ordering::Relaxed);
		} else {
			bytes.clear();
			for &sample in &buffer {
				let pcm = (sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)).round() as i16;
				bytes.extend_from_slice(&pcm.to_le_bytes());
			}
			if self.file.write_all(bytes).is_ok() {
				self.data_bytes += bytes.len() as u32;
			} else {
				self.failed = true;
				self.dropped.fetch_add(len as u64, Ordering::Relaxed);
			}
		}
		let _ = self.free.try_send(buffer);
	}
}

fn write_header(file: &mut impl Write, sample_rate: u32, data_bytes: u32) -> io::Result<()> {
	let mut header = [0u8; WAV_HEADER_BYTES as usize];
	header[0..4].copy_from_slice(b"RIFF");
	header[4..8].copy_from_slice(&(WAV_HEADER_BYTES - 8 + data_bytes).to_le_bytes());
	header[8..12].copy_from_slice(b"WAVE");
	header[12..16].copy_from_slice(b"fmt ");
	header[16..20].copy_from_slice(&16u32.to_le_bytes());
	header[20..22].copy_from_slice(&1u16.to_le_bytes());
	header[22..24].copy_from_slice(&1u16.to_le_bytes());
	header[24..28].copy_from_slice(&sample_rate.to_le_bytes());
	header[28..32].copy_from_slice(&(sample_rate * 2).to_le_bytes());
	header[32..34].copy_from_slice(&2u16.to_le_bytes());
	header[34..36].copy_from_slice(&16u16.to_le_bytes());
	header[36..40].copy_from_slice(b"data");
	header[40..44].copy_from_slice(&data_bytes.to_le_bytes());
	file.write_all(&header)
}
