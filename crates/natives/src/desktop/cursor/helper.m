// The agent cursor overlay: a click-through, nonactivating panel that blits
// premultiplied 2x BGRA sprites rendered by Rust and places the panel on
// screen. It never takes input, focus or key status, never moves the real
// pointer and reads no pixels.
//
// stdin: a little-endian Record, followed by premultiplied BGRA8 pixels
// at 2x when the extent is nonzero. Zero extent reuses the last bitmap.
// A zero owner denotes display input. Hide acknowledges once off screen.
// stdout: five ready bytes after launch (flags: bit 1 the user asked for
// reduced motion, bit 2 ScreenCaptureKit display capture; then the panel's
// window number), then one byte per hide.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <fcntl.h>
#include <stdint.h>
#include <unistd.h>

static const CGFloat Side = 56, Hotspot = 24;
enum { Scale = 2, MaxPixels = 4 * 1024 * 1024 };

@interface CursorPanel : NSPanel
@end
@implementation CursorPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

// One helper per overlay. Only the main thread reads or replaces the sprite.
static CGImageRef bitmap;
static CGFloat extentLeft = -Hotspot, extentTop = -Hotspot;
static CGFloat extentRight = Side - Hotspot, extentBottom = Side - Hotspot;
static CGColorSpaceRef srgb;

@interface CursorView : NSView
@end
@implementation CursorView
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)drawRect:(NSRect)dirty {
	(void)dirty;
	if (!bitmap) return;
	CGFloat w = extentRight - extentLeft, h = extentBottom - extentTop;
	CGContextRef c = NSGraphicsContext.currentContext.CGContext;
	CGContextSaveGState(c);
	// CGImage rows run top-down; flip across the sprite's point rect in this
	// flipped view so clipping via view.bounds.origin never moves the hotspot.
	CGContextTranslateCTM(c, 0, h);
	CGContextScaleCTM(c, 1, -1);
	CGContextSetInterpolationQuality(c, kCGInterpolationNone);
	CGContextDrawImage(c, CGRectMake(0, 0, w, h), bitmap);
	CGContextRestoreGState(c);
}
@end

enum { OpShow = 1, OpHide = 2, OpRefresh = 3 };

typedef struct {
	uint32_t op;
	float x, y, opacity;
	int32_t left, top, right, bottom;
	uint32_t target, owner, anchor;
} Record;

static CursorPanel *panel;
static CursorView *view;

static void Exit(void) { _exit(0); }

static void ReadAll(void *buffer, size_t size) {
	size_t got = 0;
	while (got < size) {
		ssize_t n = read(STDIN_FILENO, (char *)buffer + got, size - got);
		if (n <= 0) Exit();
		got += (size_t)n;
	}
}

// Read and validate the complete image before sending anything to AppKit.
static NSData *ReadBitmap(Record r) {
	if (r.op != OpShow && r.op != OpRefresh) Exit();
	if (!(r.left || r.top || r.right || r.bottom)) return nil;
	int64_t w = ((int64_t)r.right - r.left) * Scale;
	int64_t h = ((int64_t)r.bottom - r.top) * Scale;
	if (w <= 0 || h <= 0 || w > MaxPixels / h) Exit();
	NSMutableData *pixels = [NSMutableData dataWithLength:(NSUInteger)(w * h) * 4];
	if (!pixels) Exit();
	ReadAll(pixels.mutableBytes, pixels.length);
	return pixels;
}

static void SetBitmap(Record r, NSData *pixels) {
	extentLeft = r.left; extentTop = r.top; extentRight = r.right; extentBottom = r.bottom;
	size_t w = (r.right - r.left) * Scale, h = (r.bottom - r.top) * Scale;
	if (!srgb) srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
	CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)pixels);
	if (!provider) Exit();
	if (bitmap) CGImageRelease(bitmap);
	bitmap = CGImageCreate(w, h, 8, 32, w * 4, srgb,
		kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst, provider, NULL, false, kCGRenderingIntentDefault);
	CGDataProviderRelease(provider);
	if (!bitmap) Exit();
}

static NSWindowCollectionBehavior displayBehavior;
static CGWindowID lastTarget;
static uint32_t lastOwner;
// The hotspot of the last new cue, and its offset into the target window.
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

// The panel's rect: the drag's extent, or the arrow's own cell, around a hotspot.
static CGRect Sprite(CGPoint at) {
	return CGRectMake(at.x + extentLeft, at.y + extentTop, extentRight - extentLeft, extentBottom - extentTop);
}

static BOOL Place(Record r, CGPoint at) {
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
	if (r.op == OpRefresh && anchored && CGPointEqualToPoint(at, lastPoint)) {
		at = CGPointMake(bounds.origin.x + localPoint.x, bounds.origin.y + localPoint.y);
	} else {
		lastPoint = at;
		localPoint = CGPointMake(at.x - bounds.origin.x, at.y - bounds.origin.y);
		anchored = YES;
	}
	if (level >= kCGDockWindowLevel || !CGRectContainsPoint(bounds, at)) return NO;
	CGRect sprite = Sprite(at);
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
		if (panel.alphaValue != r.opacity) panel.alphaValue = r.opacity;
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

static void Show(Record record, NSData *payload) {
	if (payload) {
		SetBitmap(record, payload);
		view.needsDisplay = YES;
	}
	BOOL scoped = record.owner != 0;
	if (lastTarget != record.target || lastOwner != record.owner) {
		[panel orderOut:nil];
		displaced = nil;
		panel.collectionBehavior = scoped ? NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorFullScreenAuxiliary : displayBehavior;
		lastTarget = record.target;
		lastOwner = record.owner;
		anchored = NO;
	}
	CGPoint at = CGPointMake(record.x, record.y);
	if (scoped) {
		if (!Place(record, at)) {
			if (panel.visible) { panel.alphaValue = 0; [panel orderOut:nil]; }
			anchored = NO;
			return;
		}
	} else {
		CGRect sprite = Sprite(at);
		sprite.origin.x = round(sprite.origin.x);
		sprite.origin.y = round(sprite.origin.y);
		Position(sprite, sprite);
		if (!panel.visible) {
			panel.level = CGWindowLevelForKey(kCGCursorWindowLevelKey) - 1;
			[panel orderFrontRegardless];
		}
		panel.alphaValue = record.opacity;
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
		// EOF normally ends the helper. Also watch the parent in case
		// another process inherited its end of the socket.
		__attribute__((objc_precise_lifetime)) dispatch_source_t death =
			dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, (uintptr_t)parent, DISPATCH_PROC_EXIT, dispatch_get_main_queue());
		if (death) {
			dispatch_source_set_event_handler(death, ^{ Exit(); });
			dispatch_resume(death);
		}
		if (getppid() != parent) Exit();
		[NSThread detachNewThreadWithBlock:^{
			// Bound in-flight work to one record at a time so the main queue
			// never accumulates backlog and bitmap + placement apply atomically.
			for (;;) @autoreleasepool {
				Record record;
				ReadAll(&record, sizeof record);
				NSData *payload = record.op == OpHide ? nil : ReadBitmap(record);
				dispatch_sync(dispatch_get_main_queue(), ^{
					if (record.op == OpHide) Hide();
					else Show(record, payload);
				});
			}
		}];
		[NSApp run];
	}
	return 0;
}
