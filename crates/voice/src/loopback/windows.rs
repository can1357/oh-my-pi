use std::{ptr, slice, time::Instant};

use ::windows::Win32::{
	Media::Audio::{
		AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
		AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, IAudioCaptureClient,
		IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator, WAVEFORMATEX, eConsole, eRender,
	},
	System::Com::{
		CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
	},
};

use super::{Capture, FRAME, RATE, VoiceResult};

struct Apartment;
impl Drop for Apartment {
	fn drop(&mut self) {
		// SAFETY: one successful CoInitializeEx, on this same blocking thread.
		unsafe { CoUninitialize() };
	}
}

struct Running<'a>(&'a IAudioClient);
impl Drop for Running<'_> {
	fn drop(&mut self) {
		// SAFETY: this reference outlives the successful Start, on its COM
		// thread.
		let _ = unsafe { self.0.Stop() };
	}
}

pub(super) fn capture(c: &mut Capture<'_>) -> VoiceResult<()> {
	let failed = |e: ::windows::core::Error| format!("WASAPI system-output capture failed: {e}");
	// SAFETY: every interface is created, used and released on this thread,
	// inside the balanced apartment. No pointer escapes its synchronous call.
	unsafe {
		CoInitializeEx(None, COINIT_MULTITHREADED)
			.ok()
			.map_err(failed)?;
		let _apartment = Apartment;
		let enumerator: IMMDeviceEnumerator =
			CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(failed)?;
		let endpoint = enumerator
			.GetDefaultAudioEndpoint(eRender, eConsole)
			.map_err(failed)?;
		let client: IAudioClient = endpoint.Activate(CLSCTX_ALL, None).map_err(failed)?;
		let format = WAVEFORMATEX {
			wFormatTag:      1,
			nChannels:       2,
			nSamplesPerSec:  RATE,
			nAvgBytesPerSec: RATE * FRAME as u32,
			nBlockAlign:     FRAME as u16,
			wBitsPerSample:  16,
			cbSize:          0,
		};
		client
			.Initialize(
				AUDCLNT_SHAREMODE_SHARED,
				AUDCLNT_STREAMFLAGS_LOOPBACK
					| AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
					| AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
				300_000,
				0,
				&format,
				None,
			)
			.map_err(failed)?;
		let source: IAudioCaptureClient = client.GetService().map_err(failed)?;
		let max_frames = client.GetBufferSize().map_err(failed)?;
		if !c.active()? {
			return Ok(());
		}
		client.Start().map_err(failed)?;
		let _running = Running(&client);
		// Loopback delivers no packets while nothing plays: place each packet by
		// its QPC time so silent stretches stay in the export.
		c.start_clock(Instant::now());
		while c.active()? {
			if source.GetNextPacketSize().map_err(failed)? == 0 {
				c.pause();
				continue;
			}
			let (mut data, mut frames, mut flags, mut qpc) = (ptr::null_mut(), 0, 0, 0u64);
			source
				.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&raw mut qpc))
				.map_err(failed)?;
			let silence = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
			if frames > max_frames || (!silence && frames > 0 && data.is_null()) {
				let _ = source.ReleaseBuffer(frames);
				return Err("WASAPI returned an invalid system-output packet".into());
			}
			let bytes = frames as usize * FRAME;
			// QPC position is in 100 ns units.
			c.place(qpc as f64 / 1e7, frames as usize, Instant::now());
			if silence {
				c.silence(bytes);
			} else if bytes != 0 {
				// WASAPI guarantees one contiguous packet until ReleaseBuffer,
				// with the sample layout supplied to Initialize above.
				c.push(slice::from_raw_parts(data, bytes));
			}
			source.ReleaseBuffer(frames).map_err(failed)?;
		}
	}
	c.pad_until(Instant::now());
	Ok(())
}
