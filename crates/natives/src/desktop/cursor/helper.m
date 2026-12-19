// The agent cursor overlay: a click-through, nonactivating panel that draws
// the frames the addon streams on stdin. It never takes input, focus or key
// status, never moves the real pointer and reads no pixels.
//
// stdin: records of 8 little-endian floats [op, x, y, opacity, press, r0, r1, r2]
// in global display points (top-left origin of the primary display). op 1
// shows the frame, op 2 hides and acknowledges one byte once the panel is off
// screen. A ripple below 0 is absent. EOF or the parent's exit ends the helper.
// stdout: five ready bytes after launch (flags: bit 1 the user asked for
// reduced motion, bit 2 ScreenCaptureKit display capture; then the panel's
// window number), then one byte per hide.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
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

typedef struct { float v[8]; } Record;

static CursorPanel *panel;
static CursorView *view;

static void Exit(void) { _exit(0); }

static void Show(const float *r) {
	CGFloat primary = CGDisplayBounds(CGMainDisplayID()).size.height;
	// Cocoa's y axis grows up from the primary display's lower edge.
	NSPoint origin = NSMakePoint(round(r[1] - Hotspot), round(primary - (r[2] - Hotspot) - Side));
	[panel setFrameOrigin:origin];
	panel.alphaValue = r[3];
	view.press = r[4];
	view.r0 = r[5]; view.r1 = r[6]; view.r2 = r[7];
	view.needsDisplay = YES;
	if (!panel.visible) [panel orderFrontRegardless]; // never makeKey: no activation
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
	[panel orderOut:nil];
	Acknowledge((CGWindowID)panel.windowNumber, 100);
}

int main(int argc, char **argv) {
	@autoreleasepool {
		if (argc != 2) return 2;
		pid_t parent = (pid_t)atoi(argv[1]);
		if (getppid() != parent) return 3;
		[NSApplication sharedApplication];
		if (![NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory]) return 4;
		panel = [[CursorPanel alloc] initWithContentRect:NSMakeRect(0, 0, Side, Side) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
		panel.releasedWhenClosed = NO;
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
			float record[8];
			for (;;) {
				size_t got = 0;
				while (got < sizeof record) {
					ssize_t n = read(STDIN_FILENO, (char *)record + got, sizeof record - got);
					if (n <= 0) Exit();
					got += (size_t)n;
				}
				Record copy;
				memcpy(copy.v, record, sizeof copy.v);
				dispatch_async(dispatch_get_main_queue(), ^{
					if (copy.v[0] == 1) Show(copy.v);
					else if (copy.v[0] == 2) Hide();
					else Exit();
				});
			}
		}];
		[NSApp run];
	}
	return 0;
}
