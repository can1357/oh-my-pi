//! Strict window source. Each grab owns its graphics item, one-buffer pool and
//! session. There is no monitor source, shared HWND cache or GDI fallback here.

mod readback;
mod target;

use std::{
	sync::LazyLock,
	time::{Duration, Instant},
};

use image::RgbaImage;
use windows::{
	Foundation::Metadata::ApiInformation,
	Graphics::{
		Capture::{
			Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
			GraphicsCaptureSession, IDirect3D11CaptureFramePoolStatics2,
		},
		DirectX::DirectXPixelFormat,
	},
	Win32::{
		Foundation::{
			E_ACCESSDENIED, E_NOINTERFACE, REGDB_E_CLASSNOTREG, RO_E_CLOSED, RPC_E_CHANGED_MODE, S_OK,
		},
		System::WinRT::{
			Graphics::Capture::IGraphicsCaptureItemInterop, RO_INIT_MULTITHREADED,
			RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize,
		},
	},
	core::{Error, HSTRING, Result as WinResult, factory},
};
use windows_sys::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

use super::super::{
	control,
	error::{CoreResult, DesktopError},
	feed::MAX_SOURCE_PIXELS,
	frame::FrameGeometry,
	observation::Acquisition,
	types::DesktopWindow,
};

const FRAME_TIMEOUT: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(8);

/// WGC's `SystemRelativeTime` is QPC time expressed in 100 ns units. Use one
/// process-wide mapping so two reads of the same native sample compare equal.
struct SampleClock {
	qpc_100ns: u64,
	instant:   Instant,
}

impl SampleClock {
	fn global() -> CoreResult<&'static Self> {
		static CLOCK: LazyLock<CoreResult<SampleClock>> = LazyLock::new(SampleClock::calibrate);
		CLOCK.as_ref().map_err(Clone::clone)
	}

	fn calibrate() -> CoreResult<Self> {
		let (mut frequency, mut counter) = (0, 0);
		let instant = Instant::now();
		// SAFETY: both functions write one i64 to valid and distinct outputs.
		if unsafe {
			QueryPerformanceCounter(&mut counter) == 0
				|| QueryPerformanceFrequency(&mut frequency) == 0
		} || frequency <= 0
			|| counter < 0
		{
			return Err(DesktopError::capture_failed("Windows graphics capture clock unavailable"));
		}
		let qpc_100ns = u64::try_from(i128::from(counter) * 10_000_000 / i128::from(frequency))
			.map_err(|_| {
				DesktopError::capture_failed("Windows graphics capture clock out of range")
			})?;
		Ok(Self { qpc_100ns, instant })
	}

	fn acquisition(&self, timestamp: i64) -> CoreResult<Acquisition> {
		let sample = u64::try_from(timestamp).map_err(|_| {
			DesktopError::capture_failed("negative Windows graphics capture timestamp")
		})?;
		let ticks = self.qpc_100ns.abs_diff(sample);
		let delta = Duration::new(ticks / 10_000_000, ((ticks % 10_000_000) * 100) as u32);
		let instant = if sample < self.qpc_100ns {
			self.instant.checked_sub(delta)
		} else {
			self.instant.checked_add(delta)
		}
		.ok_or_else(|| {
			DesktopError::capture_failed("Windows graphics capture timestamp out of range")
		})?;
		Ok(Acquisition::at(instant))
	}
}

fn native(error: Error) -> DesktopError {
	match error.code() {
		E_ACCESSDENIED => DesktopError::permission_denied("Windows denied graphics capture"),
		E_NOINTERFACE | REGDB_E_CLASSNOTREG => {
			DesktopError::unsupported("required Windows graphics capture API is unavailable")
		},
		RO_E_CLOSED => DesktopError::window_unavailable("Windows closed the window capture source"),
		_ => DesktopError::capture_failed(format!("Windows graphics capture failed: {error}")),
	}
}

struct Apartment;

impl Apartment {
	fn enter() -> CoreResult<Self> {
		// SAFETY: only initializes the calling thread. Preserve its apartment if
		// the worker already initialized COM for UI Automation.
		unsafe {
			match RoInitialize(RO_INIT_MULTITHREADED) {
				Err(e) if e.code() == RPC_E_CHANGED_MODE => RoInitialize(RO_INIT_SINGLETHREADED),
				result => result,
			}
		}
		.map_err(native)?;
		Ok(Self)
	}
}

impl Drop for Apartment {
	fn drop(&mut self) {
		// SAFETY: balances a successful RoInitialize on this same thread.
		unsafe { RoUninitialize() };
	}
}

fn interop() -> CoreResult<IGraphicsCaptureItemInterop> {
	if !GraphicsCaptureSession::IsSupported().map_err(native)?
		|| !ApiInformation::IsWriteablePropertyPresent(
			&HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureSession"),
			&HSTRING::from("IsCursorCaptureEnabled"),
		)
		.map_err(native)?
	{
		return Err(DesktopError::unsupported(
			"this desktop does not support isolated, cursor-free Windows graphics capture",
		));
	}
	factory::<Direct3D11CaptureFramePool, IDirect3D11CaptureFramePoolStatics2>().map_err(native)?;
	factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(native)
}

/// API availability, not permission to capture a particular HWND.
/// Does not open a session, request access or take any pixels.
pub(crate) fn supported() -> bool {
	Apartment::enter().is_ok_and(|_apartment| interop().is_ok())
}

fn verify_generation(expected: Option<u64>, created: u64) -> CoreResult<()> {
	if expected != Some(created) {
		return Err(DesktopError::invalid_coordinate_frame(
			"Win32 capture belongs to a different process lifetime",
		));
	}
	Ok(())
}

pub(super) fn validate_presentation_window(window: &DesktopWindow) -> CoreResult<()> {
	target::WindowPin::new(window)?.verify(window)
}

pub(super) fn validate(window: &DesktopWindow, frame: &FrameGeometry) -> CoreResult<()> {
	let pin = target::WindowPin::new(window)?;
	verify_generation(frame.source_generation, pin.created)?;
	pin.verify(window)
}

/// Make Close explicit even on cancellation/unwind; a failed close on the
/// successful path prevents us from returning a frame as a valid observation.
struct Lease<T> {
	resource: T,
	close:    Option<fn(&T) -> WinResult<()>>,
}

impl<T> Lease<T> {
	fn with<R>(
		resource: T,
		close: fn(&T) -> WinResult<()>,
		action: impl FnOnce(&T) -> CoreResult<R>,
	) -> CoreResult<R> {
		let mut lease = Self { resource, close: Some(close) };
		let result = action(&lease.resource);
		lease.close = None;
		let closed = close(&lease.resource).map_err(native);
		let value = result?;
		closed?;
		Ok(value)
	}
}

impl<T> Drop for Lease<T> {
	fn drop(&mut self) {
		if let Some(close) = self.close.take() {
			let _ = close(&self.resource);
		}
	}
}

fn within(
	deadline: Instant,
	now: Instant,
	check: &dyn Fn() -> CoreResult<()>,
) -> CoreResult<Duration> {
	check()?;
	deadline
		.checked_duration_since(now)
		.filter(|left| !left.is_zero())
		.ok_or_else(|| DesktopError::timeout("timed out acquiring isolated Win32 window pixels"))
}

fn poll<T>(
	mut remaining: impl FnMut() -> CoreResult<Duration>,
	mut attempt: impl FnMut() -> CoreResult<Option<T>>,
	mut wait: impl FnMut(Duration) -> CoreResult<()>,
) -> CoreResult<T> {
	loop {
		remaining()?;
		if let Some(value) = attempt()? {
			return Ok(value);
		}
		wait(remaining()?.min(POLL))?;
	}
}

pub(super) fn capture(
	window: &DesktopWindow,
	base: Option<&FrameGeometry>,
	check: &dyn Fn() -> CoreResult<()>,
) -> CoreResult<(RgbaImage, FrameGeometry, Acquisition)> {
	let deadline = Instant::now() + FRAME_TIMEOUT;
	let deadline = control::reply_deadline().map_or(deadline, |reply| deadline.min(reply));
	let remaining = || within(deadline, Instant::now(), check);
	remaining()?;
	if window.width == 0
		|| window.height == 0
		|| u64::from(window.width) * u64::from(window.height) > MAX_SOURCE_PIXELS
	{
		return Err(DesktopError::capture_failed(
			"Win32 window extent exceeds the isolated capture limit",
		));
	}
	let pin = target::WindowPin::new(window)?;
	if let Some(base) = base {
		verify_generation(base.source_generation, pin.created)?;
	}
	let _apartment = Apartment::enter()?;
	let factory = interop()?;
	let device = readback::Device::new()?;
	remaining()?;
	pin.verify(window)?;
	// SAFETY: owner/visibility/affinity and bounds verified immediately above;
	// the held process handle and subsequent checks fence delivery as well.
	let item: GraphicsCaptureItem =
		unsafe { factory.CreateForWindow(pin.hwnd()) }.map_err(native)?;
	let size = item.Size().map_err(native)?;
	if (size.Width, size.Height) != (window.width as i32, window.height as i32) {
		return Err(DesktopError::invalid_coordinate_frame(
			"WGC item extent differs from the verified window",
		));
	}
	let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
		&device.winrt,
		DirectXPixelFormat::B8G8R8A8UIntNormalized,
		1,
		size,
	)
	.map_err(native)?;
	let (image, acquired) = Lease::with(pool, Direct3D11CaptureFramePool::Close, |pool| {
		let session = pool.CreateCaptureSession(&item).map_err(native)?;
		Lease::with(session, GraphicsCaptureSession::Close, |session| {
			// Capture only this item's own contents. Older sessions have no
			// secondary-window inclusion API. Leave the OS capture border alone.
			session.SetIsCursorCaptureEnabled(false).map_err(native)?;
			match session.SetIncludeSecondaryWindows(false) {
				Err(e) if e.code() == E_NOINTERFACE => {},
				result => result.map_err(native)?,
			}
			remaining()?;
			pin.verify(window)?;
			session.StartCapture().map_err(native)?;
			let frame = poll(
				remaining,
				|| match pool.TryGetNextFrame() {
					Ok(frame) => Ok(Some(frame)),
					// S_OK with a null result is the documented empty queue. The
					// windows projection represents this as Error::empty (code 0).
					Err(e) if e.code() == S_OK => Ok(None),
					Err(e) => Err(native(e)),
				},
				control::wait,
			)?;
			Lease::with(frame, Direct3D11CaptureFrame::Close, |frame| {
				let timestamp = frame.SystemRelativeTime().map_err(native)?.Duration;
				let acquired = SampleClock::global()?.acquisition(timestamp)?;
				let actual = frame.ContentSize().map_err(native)?;
				if actual != size {
					return Err(DesktopError::invalid_coordinate_frame(
						"window resized during WGC acquisition",
					));
				}
				let image = device.read(frame, window.width, window.height, &remaining)?;
				Ok((image, acquired))
			})
		})
	})?;
	pin.verify(window)?;
	remaining()?;
	let mut frame = FrameGeometry::for_window(window, window.width, window.height);
	frame.source_generation = Some(pin.created);
	Ok((image, frame, acquired))
}

#[cfg(test)]
mod tests {
	use std::cell::Cell;

	use super::*;
	use crate::desktop::error::ErrorCode;

	#[test]
	fn repeated_buffer_timestamp_does_not_turn_into_a_new_sample() {
		let clock = SampleClock { qpc_100ns: 20_000_000, instant: Instant::now() };
		let old = clock.acquisition(19_900_000).unwrap();
		assert_eq!(old, clock.acquisition(19_900_000).unwrap());
		let earlier = clock
			.instant
			.checked_sub(Duration::from_millis(10))
			.expect("clock after boot");
		assert_eq!(old, Acquisition::at(earlier));
		assert_eq!(
			clock.acquisition(20_100_000).unwrap(),
			Acquisition::at(clock.instant + Duration::from_millis(10))
		);
		assert!(clock.acquisition(-1).is_err());
	}

	#[test]
	fn observation_cannot_follow_a_recycled_pid_or_a_legacy_gdi_frame() {
		assert!(verify_generation(Some(123), 123).is_ok());
		assert!(verify_generation(Some(123), 124).is_err());
		assert!(verify_generation(None, 123).is_err());
	}

	#[test]
	fn empty_queue_expires_and_closes_once_without_another_read() {
		let start = Instant::now();
		let now = Cell::new(start);
		let closes = Cell::new(0);
		let attempts = Cell::new(0);
		let error = Lease::with(
			&closes,
			|closed| {
				closed.set(closed.get() + 1);
				Ok(())
			},
			|_| {
				poll(
					|| within(start + POLL + Duration::from_millis(1), now.get(), &|| Ok(())),
					|| {
						attempts.set(attempts.get() + 1);
						Ok(None::<()>)
					},
					|duration| {
						now.set(now.get() + duration);
						Ok(())
					},
				)
			},
		)
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::Timeout);
		assert_eq!((attempts.get(), closes.get()), (2, 1));
	}

	#[test]
	fn cancelled_pending_frame_closes_inner_before_outer() {
		use std::cell::RefCell;
		let closed = RefCell::new(Vec::new());
		let cancelled = Cell::new(false);
		let close = |resource: &(&RefCell<Vec<u8>>, u8)| {
			resource.0.borrow_mut().push(resource.1);
			Ok(())
		};
		let error = Lease::with((&closed, 1), close, |_| {
			Lease::with((&closed, 2), close, |_| {
				poll(
					|| {
						if cancelled.get() {
							Err(DesktopError::cancelled("closed"))
						} else {
							Ok(POLL)
						}
					},
					|| Ok(None::<()>),
					|_| {
						cancelled.set(true);
						Ok(())
					},
				)
			})
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::Cancelled);
		assert_eq!(&*closed.borrow(), &[2, 1]);
	}

	#[test]
	fn denial_or_lost_api_does_not_become_an_empty_queue_or_success() {
		for (code, expected) in [
			(E_ACCESSDENIED, ErrorCode::PermissionDenied),
			(REGDB_E_CLASSNOTREG, ErrorCode::Unsupported),
			(RO_E_CLOSED, ErrorCode::WindowUnavailable),
		] {
			let result = poll(
				|| Ok(POLL),
				|| Err::<Option<()>, _>(native(Error::from_hresult(code))),
				|_| panic!("retrying failed capture"),
			);
			assert_eq!(result.unwrap_err().code, expected);
		}
	}
}
