use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
	PermissionDenied,
	CaptureFailed,
	InputFailed,
	InputBusy,
	Cancelled,
	UserIntervened,
	BackgroundUnavailable,
	WindowNotFound,
	WindowUnavailable,
	InvalidTarget,
	InvalidKey,
	InvalidCoordinateFrame,
	StaleRef,
	AxUnsupported,
	AxFailed,
	AxUnconfirmed,
	Unsupported,
	SpaceUnsupported,
	SpaceMoveDenied,
	Timeout,
	Closed,
	Internal,
}

impl ErrorCode {
	pub(crate) const fn as_str(self) -> &'static str {
		match self {
			Self::PermissionDenied => "PermissionDenied",
			Self::CaptureFailed => "CaptureFailed",
			Self::InputFailed => "InputFailed",
			Self::InputBusy => "InputBusy",
			Self::Cancelled => "Cancelled",
			Self::UserIntervened => "UserIntervened",
			Self::BackgroundUnavailable => "BackgroundUnavailable",
			Self::WindowNotFound => "WindowNotFound",
			Self::WindowUnavailable => "WindowUnavailable",
			Self::InvalidTarget => "InvalidTarget",
			Self::InvalidKey => "InvalidKey",
			Self::InvalidCoordinateFrame => "InvalidCoordinateFrame",
			Self::StaleRef => "StaleRef",
			Self::AxUnsupported => "AxUnsupported",
			Self::AxFailed => "AxFailed",
			Self::AxUnconfirmed => "AxUnconfirmed",
			Self::Unsupported => "Unsupported",
			Self::SpaceUnsupported => "SpaceUnsupported",
			Self::SpaceMoveDenied => "SpaceMoveDenied",
			Self::Timeout => "Timeout",
			Self::Closed => "Closed",
			Self::Internal => "Internal",
		}
	}
}

#[derive(Debug, Clone)]
pub struct DesktopError {
	pub code:    ErrorCode,
	pub message: String,
}

impl DesktopError {
	pub(crate) fn new(code: ErrorCode, message: impl Into<String>) -> Self {
		Self { code, message: message.into() }
	}

	pub(crate) fn permission_denied(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::PermissionDenied, message)
	}

	pub(crate) fn capture_failed(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::CaptureFailed, message)
	}

	pub(crate) fn input_failed(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::InputFailed, message)
	}

	pub(crate) fn input_busy(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::InputBusy, message)
	}

	#[cfg(any(target_os = "macos", target_os = "linux", windows))]
	pub(crate) fn user_intervened(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::UserIntervened, message)
	}

	pub(crate) fn cancelled(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::Cancelled, message)
	}

	pub(crate) fn background_unavailable(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::BackgroundUnavailable, message)
	}

	pub(crate) fn window_not_found(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::WindowNotFound, message)
	}

	/// Gives the caller the exact missing window id without replacing the
	/// backend's reason.
	pub(crate) fn name_missing_window(mut self, id: &str) -> Self {
		if self.code == ErrorCode::WindowNotFound && !self.message.starts_with("window id ") {
			let id = serde_json::to_string(id).expect("a string is always valid JSON");
			self.message = format!("window id {id}: {}", self.message);
		}
		self
	}

	pub(crate) fn window_unavailable(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::WindowUnavailable, message)
	}

	pub(crate) fn invalid_target(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::InvalidTarget, message)
	}

	pub(crate) fn invalid_key(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::InvalidKey, message)
	}

	pub(crate) fn invalid_coordinate_frame(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::InvalidCoordinateFrame, message)
	}

	pub(crate) fn stale_ref(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::StaleRef, message)
	}

	pub(crate) fn ax_unsupported() -> Self {
		Self::new(ErrorCode::AxUnsupported, "accessibility is unavailable on this backend")
	}

	pub(crate) fn ax_failed(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::AxFailed, message)
	}

	#[cfg(any(target_os = "macos", target_os = "windows", test))]
	pub(crate) fn ax_unconfirmed(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::AxUnconfirmed, message)
	}

	pub(crate) fn unsupported(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::Unsupported, message)
	}

	pub(crate) fn timeout(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::Timeout, message)
	}

	pub(crate) fn closed() -> Self {
		Self::new(ErrorCode::Closed, "desktop session is closed")
	}

	pub(crate) fn internal(message: impl Into<String>) -> Self {
		Self::new(ErrorCode::Internal, message)
	}
}

impl fmt::Display for DesktopError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		write!(f, "{}: {}", self.code.as_str(), self.message)
	}
}

impl std::error::Error for DesktopError {}

impl From<DesktopError> for napi::Error {
	fn from(error: DesktopError) -> Self {
		Self::from_reason(error.to_string())
	}
}

pub type CoreResult<T> = Result<T, DesktopError>;
