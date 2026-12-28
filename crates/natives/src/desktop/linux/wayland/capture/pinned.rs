//! Only a live `ScreenCast` session *and* its non-reconnecting `PipeWire` node
//! identify the stream. Monitor slot, size, restore token and node number alone
//! can all be reused. Subscribe to Closed before selecting/starting the source.
use std::sync::{
	Arc,
	atomic::{AtomicU8, AtomicU64, Ordering},
};

use ashpd::desktop::{
	Session,
	screencast::{Screencast, SourceType},
};
use futures::StreamExt as _;

static NEXT: AtomicU64 = AtomicU64::new(1);
const REGISTERING: u8 = 0;
const ACTIVE: u8 = 1;
const REVOKED: u8 = 2;

pub(super) struct Pin {
	generation:   u64,
	state:        Arc<AtomicU8>,
	subscription: Option<tokio::task::JoinHandle<()>>,
}

impl Pin {
	fn new(state: u8) -> Option<Self> {
		Some(Self {
			generation:   NEXT
				.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
				.ok()?,
			state:        Arc::new(AtomicU8::new(state)),
			subscription: None,
		})
	}

	/// Failure to watch revocation disables strict reads, never the ordinary
	/// portal snapshot. Drop aborts the subscription even on cancellation.
	pub(super) fn watch(session: Arc<Session<Screencast>>) -> Option<Self> {
		let mut pin = Self::new(REGISTERING)?;
		let state = Arc::clone(&pin.state);
		pin.subscription = Some(tokio::spawn(async move {
			if let Ok(closed) = session.receive_closed().await {
				futures::pin_mut!(closed);
				state.store(ACTIVE, Ordering::Release);
				let _ = closed.next().await;
			}
			state.store(REVOKED, Ordering::Release);
		}));
		Some(pin)
	}

	pub(super) fn generation(&self) -> Option<u64> {
		(self.state.load(Ordering::Acquire) == ACTIVE).then_some(self.generation)
	}

	#[cfg(test)]
	pub(super) fn fixture() -> Self {
		Self::new(ACTIVE).unwrap()
	}
}

impl Drop for Pin {
	fn drop(&mut self) {
		if let Some(task) = self.subscription.take() {
			task.abort();
		}
	}
}

/// Do not attach continuation authority to an ambiguous, wrongly-typed or
/// incomplete portal result; legacy capture may still use its first stream.
pub(super) fn identified_monitor(
	count: usize,
	source_type: Option<SourceType>,
	node: u32,
	position: Option<(i32, i32)>,
	size: Option<(i32, i32)>,
) -> bool {
	count == 1
		&& matches!(source_type, Some(SourceType::Monitor))
		&& node != u32::MAX
		&& position.is_some()
		&& size.is_some_and(|(w, h)| w > 0 && h > 0)
}

#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn incomplete_or_wrong_portal_selection_has_no_continuation_authority() {
		let check = |n, ty, node, position, size| identified_monitor(n, ty, node, position, size);
		let m = Some(SourceType::Monitor);
		let p = Some((0, 0));
		let s = Some((1280, 720));
		assert!(!check(2, m, 12, p, s));
		assert!(!check(1, Some(SourceType::Window), 12, p, s));
		assert!(!check(1, None, 12, p, s));
		assert!(!check(1, m, u32::MAX, p, s));
		assert!(!check(1, m, 12, None, s));
		assert!(!check(1, m, 12, p, None));
	}
}
