use std::time::Duration;

use image::RgbaImage;
use windows::{
	Graphics::{Capture::Direct3D11CaptureFrame, DirectX::Direct3D11::IDirect3DDevice},
	Win32::{
		Foundation::HMODULE,
		Graphics::{
			Direct3D::D3D_DRIVER_TYPE_HARDWARE,
			Direct3D11::{
				D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_FLAG_DO_NOT_WAIT,
				D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_RESOURCE_MISC_GUARDED,
				D3D11_RESOURCE_MISC_HW_PROTECTED, D3D11_RESOURCE_MISC_RESTRICT_SHARED_RESOURCE,
				D3D11_RESOURCE_MISC_RESTRICT_SHARED_RESOURCE_DRIVER,
				D3D11_RESOURCE_MISC_RESTRICTED_CONTENT, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
				D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext,
				ID3D11Texture2D,
			},
			Dxgi::{Common::DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_ERROR_WAS_STILL_DRAWING, IDXGIDevice},
		},
		System::WinRT::Direct3D11::{
			CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
		},
	},
	core::Interface,
};

use super::{CoreResult, DesktopError, control, native, poll};

pub(super) struct Device {
	pub(super) winrt: IDirect3DDevice,
	d3d:              ID3D11Device,
	context:          ID3D11DeviceContext,
}

impl Device {
	pub(super) fn new() -> CoreResult<Self> {
		let mut device = None;
		let mut context = None;
		// SAFETY: no adapter/software module; each output receives its own COM
		// ref.
		unsafe {
			D3D11CreateDevice(
				None,
				D3D_DRIVER_TYPE_HARDWARE,
				HMODULE::default(),
				D3D11_CREATE_DEVICE_BGRA_SUPPORT,
				None,
				D3D11_SDK_VERSION,
				Some(&mut device),
				None,
				Some(&mut context),
			)
		}
		.map_err(native)?;
		let d3d =
			device.ok_or_else(|| DesktopError::capture_failed("Windows returned no D3D11 device"))?;
		let context = context
			.ok_or_else(|| DesktopError::capture_failed("Windows returned no D3D11 context"))?;
		let dxgi: IDXGIDevice = d3d.cast().map_err(native)?;
		// SAFETY: dxgi is the queried interface of the live D3D11 device above.
		let winrt = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
			.and_then(|device| device.cast())
			.map_err(native)?;
		Ok(Self { winrt, d3d, context })
	}

	pub(super) fn read(
		&self,
		frame: &Direct3D11CaptureFrame,
		width: u32,
		height: u32,
		remaining: &dyn Fn() -> CoreResult<Duration>,
	) -> CoreResult<RgbaImage> {
		remaining()?;
		let surface: IDirect3DDxgiInterfaceAccess = frame
			.Surface()
			.and_then(|surface| surface.cast())
			.map_err(native)?;
		// SAFETY: query COM for the specific texture interface on this frame.
		let texture: ID3D11Texture2D = unsafe { surface.GetInterface() }.map_err(native)?;
		let mut desc = D3D11_TEXTURE2D_DESC::default();
		// SAFETY: texture is live and desc is one writable descriptor.
		unsafe { texture.GetDesc(&mut desc) };
		let restricted = D3D11_RESOURCE_MISC_HW_PROTECTED.0
			| D3D11_RESOURCE_MISC_GUARDED.0
			| D3D11_RESOURCE_MISC_RESTRICTED_CONTENT.0
			| D3D11_RESOURCE_MISC_RESTRICT_SHARED_RESOURCE.0
			| D3D11_RESOURCE_MISC_RESTRICT_SHARED_RESOURCE_DRIVER.0;
		if desc.MiscFlags & restricted as u32 != 0 {
			return Err(DesktopError::permission_denied("WGC returned a protected graphics resource"));
		}
		if u64::from(desc.Width) * u64::from(desc.Height) > super::MAX_SOURCE_PIXELS
			|| (desc.Width, desc.Height) != (width, height)
			|| desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
			|| desc.SampleDesc.Count != 1
			|| desc.ArraySize != 1
			|| desc.MipLevels != 1
		{
			return Err(DesktopError::invalid_coordinate_frame(
				"WGC texture does not match the selected window frame",
			));
		}
		let desc = D3D11_TEXTURE2D_DESC {
			Usage: D3D11_USAGE_STAGING,
			BindFlags: 0,
			CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
			MiscFlags: 0,
			..desc
		};
		let mut staging = None;
		// SAFETY: single uninitialized staging texture of the checked dimensions.
		unsafe { self.d3d.CreateTexture2D(&desc, None, Some(&mut staging)) }.map_err(native)?;
		let staging = staging
			.ok_or_else(|| DesktopError::capture_failed("Windows returned no staging texture"))?;
		// SAFETY: matching resources on the same D3D device, neither mapped yet.
		unsafe {
			self.context.CopyResource(&staging, &texture);
			self.context.Flush();
		}
		let mapped = poll(
			remaining,
			|| {
				let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
				// SAFETY: subresource zero exists, is CPU-readable, and the
				// nonblocking flag leaves cancellation/timeout under our control if
				// the GPU stalls.
				match unsafe {
					self.context.Map(
						&staging,
						0,
						D3D11_MAP_READ,
						D3D11_MAP_FLAG_DO_NOT_WAIT.0 as u32,
						Some(&mut mapped),
					)
				} {
					Ok(()) => Ok(Some(mapped)),
					Err(e) if e.code() == DXGI_ERROR_WAS_STILL_DRAWING => Ok(None),
					Err(e) => Err(native(e)),
				}
			},
			control::wait,
		)?;
		let _mapped = Mapping { context: &self.context, texture: &staging };
		let row = width as usize * 4;
		let pitch = mapped.RowPitch as usize;
		let len = (height as usize - 1)
			.checked_mul(pitch)
			.and_then(|n| n.checked_add(row))
			.filter(|&n| isize::try_from(n).is_ok() && pitch >= row && !mapped.pData.is_null())
			.ok_or_else(|| DesktopError::capture_failed("invalid mapped WGC texture layout"))?;
		// SAFETY: Map exposes height rows. Do not form a Rust slice over padding
		// (which the driver need not initialize), including the last row's tail.
		let data = mapped.pData.cast::<u8>();
		let mut rgba = Vec::new();
		rgba
			.try_reserve_exact(row * height as usize)
			.map_err(|_| DesktopError::capture_failed("not enough memory for WGC window frame"))?;
		for offset in (0..len).step_by(pitch) {
			remaining()?;
			// SAFETY: offset is a row start, with exactly `row` initialized pixel
			// bytes; Mapping keeps this staging subresource readable throughout.
			let pixels = unsafe { std::slice::from_raw_parts(data.add(offset), row) };
			for &[b, g, r, a] in pixels.as_chunks::<4>().0 {
				rgba.extend_from_slice(&[r, g, b, a]);
			}
		}
		RgbaImage::from_raw(width, height, rgba)
			.ok_or_else(|| DesktopError::capture_failed("invalid WGC image buffer"))
	}
}

struct Mapping<'a> {
	context: &'a ID3D11DeviceContext,
	texture: &'a ID3D11Texture2D,
}

impl Drop for Mapping<'_> {
	fn drop(&mut self) {
		// SAFETY: constructed only after a successful Map of this subresource.
		unsafe { self.context.Unmap(self.texture, 0) };
	}
}
