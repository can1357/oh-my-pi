// The agent cursor overlay: a click-through, nonactivating panel that draws
// the frames the addon streams on stdin. It never takes input, focus or key
// status, never moves the real pointer and reads no pixels.
//
// stdin: 8 floats [op, x, y, opacity, press, r0, r1, r2] in global points,
// then 3 uint32s [target, owner, anchor], all little endian. A zero owner
// denotes display input. Op 1 places a new cue, 3 refreshes it, 2 hides and
// acknowledges once off screen. Negative ripples are absent. EOF exits.
// stdout: five ready bytes after launch (flags: bit 1 the user asked for
// reduced motion, bit 2 ScreenCaptureKit display capture; then the panel's
// window number), then one byte per hide.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <fcntl.h>
#include <unistd.h>

static const CGFloat Side = 56, Hotspot = 24;
static const CGFloat RippleFrom = 5, RippleGrowth = 17, RippleWidth = 2.2;

@interface CursorPanel : NSPanel
@end
@implementation CursorPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

@interface CursorView : NSView
@property(nonatomic) CGFloat press;
@property(nonatomic) CGFloat r0, r1, r2;
@end
@implementation CursorView
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)drawRect:(NSRect)dirty {
	NSColor *accent = [NSColor colorWithSRGBRed:0.23 green:0.51 blue:0.96 alpha:1];
	CGFloat ripples[3] = { self.r0, self.r1, self.r2 };
	for (int i = 0; i < 3; i++) {
		CGFloat t = ripples[i];
		if (t < 0) continue;
		CGFloat radius = RippleFrom + RippleGrowth * t;
		NSBezierPath *ring = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(Hotspot - radius, Hotspot - radius, radius * 2, radius * 2)];
		ring.lineWidth = RippleWidth * (1 - 0.5 * t);
		[[accent colorWithAlphaComponent:0.85 * (1 - t)] setStroke];
		[ring stroke];
	}
	static const CGFloat arrow[7][2] = { {0,0}, {0,19.2}, {4.3,15.1}, {7.7,22.8}, {11.0,21.4}, {7.8,13.9}, {13.7,13.9} };
	CGFloat shrink = 1 - 0.2 * self.press;
	NSBezierPath *path = [NSBezierPath bezierPath];
	for (int i = 0; i < 7; i++) {
		NSPoint p = NSMakePoint(Hotspot + arrow[i][0] * shrink, Hotspot + arrow[i][1] * shrink);
		if (i == 0) [path moveToPoint:p]; else [path lineToPoint:p];
	}
	[path closePath];
	path.lineJoinStyle = NSLineJoinStyleRound;
	[NSGraphicsContext saveGraphicsState];
	NSShadow *shadow = [NSShadow new];
	shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.35];
	shadow.shadowBlurRadius = 3;
	shadow.shadowOffset = NSMakeSize(0, -1);
	[shadow set];
	path.lineWidth = 3.2; // a 1.6 pt white rim outside the fill
	[NSColor.whiteColor setStroke];
	[path stroke];
	[NSGraphicsContext restoreGraphicsState];
	[accent setFill];
	[path fill];
}
@end

typedef struct { float v[8]; uint32_t target, owner, anchor; } Record;

static CursorPanel *panel;
static CursorView *view;

static void Exit(void) { _exit(0); }

static NSWindowCollectionBehavior displayBehavior;
static CGWindowID lastTarget;
static uint32_t lastOwner;
static CGPoint lastPoint, localPoint;
static BOOL anchored;
static int presenterFD = -1;

static void Position(CGRect sprite, CGRect visible) {
	// The panel clips the sprite. Keep the view in sprite coordinates so
	// clipping its top or left edge never moves the hotspot.
	CGFloat primary = CGDisplayBounds(CGMainDisplayID()).size.height;
	NSRect frame = NSMakeRect(visible.origin.x, primary - CGRectGetMaxY(visible), visible.size.width, visible.size.height);
	if (!NSEqualRects(panel.frame, frame)) [panel setFrame:frame display:NO];
	NSPoint offset = NSMakePoint(visible.origin.x - sprite.origin.x, visible.origin.y - sprite.origin.y);
	if (!NSEqualPoints(view.bounds.origin, offset)) {
		[view setBoundsOrigin:offset];
		view.needsDisplay = YES;
	}
}

static BOOL ClearGap(CFArrayRef above, CFIndex i, CFIndex end, CGRect sprite) {
	if (i == end) return YES;
	CFMutableArrayRef gap = CFArrayCreateMutable(NULL, end - i, NULL);
	CFArrayAppendArray(gap, above, CFRangeMake(i, end - i));
	NSArray *windows = CFBridgingRelease(CGWindowListCreateDescriptionFromArray(gap));
	CFRelease(gap);
	if (windows.count != (NSUInteger)(end - i)) return NO;
	for (NSDictionary *row in windows) {
		CGRect rect;
		if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)row[(__bridge NSString *)kCGWindowBounds], &rect) ||
			CGRectIntersectsRect(rect, sprite)) return NO;
	}
	return YES;
}

// Try once to get below each new neighbour. Two cursors parked on one
// window must not endlessly trade places to be closest to the target.
static NSMutableIndexSet *displaced;
static BOOL ClearToAnchor(CFArrayRef above, CFIndex end, CGRect sprite, BOOL *reorder) {
	CFRange range = CFRangeMake(0, end);
	CFIndex i = CFArrayGetFirstIndexOfValue(above, range, (const void *)(uintptr_t)panel.windowNumber);
	if (i == kCFNotFound) { *reorder = YES; return NO; }
	if (++i == end) return YES;
	NSUInteger below = (uintptr_t)CFArrayGetValueAtIndex(above, i);
	if (![displaced containsIndex:below]) {
		if (!displaced) displaced = [NSMutableIndexSet indexSet];
		[displaced addIndex:below];
		*reorder = YES;
		return NO;
	}
	return ClearGap(above, i, end, sprite);
}

static BOOL Place(Record r, CGRect sprite) {
	if (!r.target) return NO;
	NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, r.target));
	NSDictionary *row = rows.firstObject;
	CGRect bounds;
	if (!row || [row[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] != r.target ||
		[row[(__bridge NSString *)kCGWindowOwnerPID] unsignedIntValue] != r.owner ||
		![row[(__bridge NSString *)kCGWindowIsOnscreen] boolValue] ||
		![row[(__bridge NSString *)kCGWindowAlpha] doubleValue] ||
		!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)row[(__bridge NSString *)kCGWindowBounds], &bounds)) return NO;
	NSInteger level = [row[(__bridge NSString *)kCGWindowLayer] integerValue];
	// A drag that moves the window already includes that movement. Follow the
	// window only when redrawing a point that has come to rest.
	if (r.v[0] == 3 && anchored && CGPointEqualToPoint(sprite.origin, lastPoint)) {
		sprite.origin = CGPointMake(bounds.origin.x + localPoint.x, bounds.origin.y + localPoint.y);
	} else {
		lastPoint = sprite.origin;
		localPoint = CGPointMake(lastPoint.x - bounds.origin.x, lastPoint.y - bounds.origin.y);
		anchored = YES;
	}
	if (level >= kCGDockWindowLevel || !CGRectContainsPoint(bounds, CGPointMake(sprite.origin.x + Hotspot, sprite.origin.y + Hotspot))) return NO;
	sprite.origin.x = floor(sprite.origin.x);
	sprite.origin.y = floor(sprite.origin.y);
	CGRect visible = CGRectIntersection(bounds, sprite);

	CFArrayRef above = CGWindowListCreate(kCGWindowListOptionOnScreenAboveWindow, r.target);
	if (!above) return NO;
	CFIndex n = CFArrayGetCount(above);
	if (!r.anchor) {
		// No local placement. A foreign or opening presenter may still
		// hold the lease. On Darwin F_GETLK observes flock without taking it.
		struct flock probe = { .l_type = F_RDLCK, .l_whence = SEEK_SET };
		if (presenterFD < 0 || fcntl(presenterFD, F_GETLK, &probe) < 0 || probe.l_type != F_UNLCK) {
			CFRelease(above);
			return NO;
		}
		r.anchor = r.target;
	} else if (r.anchor != r.target) {
		CFIndex i = CFArrayGetFirstIndexOfValue(above, CFRangeMake(0, n), (const void *)(uintptr_t)r.anchor);
		if (i == kCFNotFound || !ClearGap(above, i + 1, n, visible)) {
			CFRelease(above);
			return NO;
		}
		n = i;
	}
	BOOL reorder = panel.level != level;
	BOOL placed = ClearToAnchor(above, n, visible, &reorder);
	CFRelease(above);
	if (placed && panel.level == level) {
		Position(sprite, visible);
		if (panel.alphaValue != r.v[3]) panel.alphaValue = r.v[3];
		return YES;
	}
	// Never expose a new position until WindowServer confirms its order.
	panel.alphaValue = 0;
	if (!reorder) return YES;
	Position(sprite, visible);
	panel.level = level;
	[panel orderWindow:NSWindowAbove relativeTo:r.anchor];
	return YES;
}

static void Show(Record record) {
	const float *r = record.v;
	BOOL scoped = record.owner != 0;
	if (lastTarget != record.target || lastOwner != record.owner) {
		[panel orderOut:nil];
		displaced = nil;
		panel.collectionBehavior = scoped ? NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorFullScreenAuxiliary : displayBehavior;
		lastTarget = record.target;
		lastOwner = record.owner;
		anchored = NO;
	}
	CGRect sprite = CGRectMake(r[1] - Hotspot, r[2] - Hotspot, Side, Side);
	if (scoped) {
		if (!Place(record, sprite)) {
			if (panel.visible) { panel.alphaValue = 0; [panel orderOut:nil]; }
			anchored = NO;
			return;
		}
	} else {
		sprite.origin.x = round(sprite.origin.x);
		sprite.origin.y = round(sprite.origin.y);
		Position(sprite, sprite);
		if (!panel.visible) {
			panel.level = CGWindowLevelForKey(kCGCursorWindowLevelKey) - 1;
			[panel orderFrontRegardless];
		}
		panel.alphaValue = r[3];
	}
	if (view.press != r[4] || view.r0 != r[5] || view.r1 != r[6] || view.r2 != r[7]) {
		view.press = r[4];
		view.r0 = r[5]; view.r1 = r[6]; view.r2 = r[7];
		view.needsDisplay = YES;
	}
}

static BOOL Onscreen(CGWindowID number) {
	NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, number));
	for (NSDictionary *row in rows)
		if ([row[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == number)
			return [row[(__bridge NSString *)kCGWindowIsOnscreen] boolValue];
	return NO;
}

static void Acknowledge(CGWindowID number, int tries) {
	// WindowServer commits ordering asynchronously; answer once the panel is
	// gone from the screen so a capture right after cannot see it.
	if (tries > 0 && Onscreen(number)) {
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ Acknowledge(number, tries - 1); });
		return;
	}
	unsigned char ack = 1;
	if (write(STDOUT_FILENO, &ack, 1) != 1) Exit();
}

static void Hide(void) {
	displaced = nil;
	anchored = NO;
	[panel orderOut:nil];
	Acknowledge((CGWindowID)panel.windowNumber, 100);
}

int main(int argc, char **argv) {
	@autoreleasepool {
		if (argc != 2 && argc != 3) return 2;
		if (argc == 3) presenterFD = atoi(argv[2]);
		pid_t parent = (pid_t)atoi(argv[1]);
		if (getppid() != parent) return 3;
		[NSApplication sharedApplication];
		if (![NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory]) return 4;
		panel = [[CursorPanel alloc] initWithContentRect:NSMakeRect(0, 0, Side, Side) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
		panel.releasedWhenClosed = NO;
		panel.animationBehavior = NSWindowAnimationBehaviorNone;
		panel.title = @"Pi agent cursor";
		panel.opaque = NO; panel.backgroundColor = NSColor.clearColor; panel.hasShadow = NO;
		panel.ignoresMouseEvents = YES; panel.acceptsMouseMovedEvents = NO; panel.hidesOnDeactivate = NO;
		panel.becomesKeyOnlyIfNeeded = YES; panel.movable = NO;
		// Best effort: ScreenCaptureKit on macOS 15+ ignores this, so the addon
		// also conceals the panel before its own captures.
		panel.sharingType = NSWindowSharingNone;
		// Skydive's shared-control cursor panels use the same behavior
		// (0x40151): every space and app, full-screen auxiliary, out of cycling.
		NSWindowCollectionBehavior behavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorStationary
			| NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorFullScreenAuxiliary;
		if (@available(macOS 13.0, *)) behavior |= NSWindowCollectionBehaviorCanJoinAllApplications;
		displayBehavior = behavior;
		panel.collectionBehavior = behavior;
		// Just below the real pointer, above menus and full-screen apps.
		panel.level = CGWindowLevelForKey(kCGCursorWindowLevelKey) - 1;
		view = [[CursorView alloc] initWithFrame:NSMakeRect(0, 0, Side, Side)];
		view.r0 = view.r1 = view.r2 = -1;
		panel.contentView = view;
		// Ready: flags, then the panel's window number (little-endian) so the
		// addon's own display captures can leave it out.
		uint32_t number = (uint32_t)panel.windowNumber;
		unsigned char flags = 1 | ([[NSWorkspace sharedWorkspace] accessibilityDisplayShouldReduceMotion] ? 2 : 0);
		// Pi's display captures use ScreenCaptureKit from macOS 14, whose
		// filters leave this window out by number.
		if (@available(macOS 14.0, *)) flags |= 4;
		unsigned char ready[5] = { flags,
			number & 0xff, (number >> 8) & 0xff, (number >> 16) & 0xff, number >> 24 };
		if (write(STDOUT_FILENO, ready, sizeof ready) != sizeof ready) return 4;
		dispatch_source_t watch = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
		dispatch_source_set_timer(watch, DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC, 100 * NSEC_PER_MSEC);
		dispatch_source_set_event_handler(watch, ^{ if (getppid() != parent) Exit(); });
		dispatch_resume(watch);
		[NSThread detachNewThreadWithBlock:^{
			for (;;) {
				Record record;
				size_t got = 0;
				while (got < sizeof record) {
					ssize_t n = read(STDIN_FILENO, (char *)&record + got, sizeof record - got);
					if (n <= 0) Exit();
					got += (size_t)n;
				}
				dispatch_async(dispatch_get_main_queue(), ^{
					if (record.v[0] == 1 || record.v[0] == 3) Show(record);
					else if (record.v[0] == 2) Hide();
					else Exit();
				});
			}
		}];
		[NSApp run];
	}
	return 0;
}
