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

@interface CursorPanel : NSPanel
@end
@implementation CursorPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

// The helper is a standalone executable. Keep the pixel grid and colors
// in sync with sprite.rs (Windows/X11).
static uint32_t Mix(uint32_t a, uint32_t b, CGFloat t) {
	uint32_t color = 0xff000000;
	for (int shift = 0; shift < 24; shift += 8) {
		int from = (a >> shift) & 255, to = (b >> shift) & 255;
		color |= (uint32_t)round(from + (to - from) * t) << shift;
	}
	return color;
}

// A transparent cell around the outline prevents Core Graphics from
// extending the outermost pixel to the image bounds at fractional scales.
enum { FaceWidth = 22, FaceHeight = 26, FaceTip = 2 };

static CGImageRef Face(int press) {
	static const char *const rows[] = {
		"##", "###", "####", "######", "#######", "########", "##########",
		"###########", "############", "##############", "###############",
		"################", "##################", "##########", "##########",
		"#####.#####", "####..#####", "###....#####", "#......#####",
		"........#####", "........#####", ".........#####"
	};
	static const int order[] = {0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5};
	// The view draws only on the main thread. Keep the five tiny images and
	// their backing pixels for the lifetime of the helper.
	static CGImageRef images[5];
	static uint32_t pixels[5][FaceHeight][FaceWidth];
	if (images[press]) return images[press];
	uint32_t (*face)[FaceWidth] = pixels[press];
	CGFloat k = 1 - 0.13 * press / 4;
	int w = round(18 * k) - 1, h = round(22 * k) - 1;
	for (int j = 0; j < 22; j++) {
		for (int i = 0; rows[j][i]; i++) {
			if (rows[j][i] != '#') continue;
			int x = round(i * w / 17.0), y = round(j * h / 21.0);
			// Outline after compression so no edge drops out at 1x.
			for (int dy = y + FaceTip - 1; dy <= y + FaceTip + 1; dy++)
				for (int dx = x + FaceTip - 1; dx <= x + FaceTip + 1; dx++)
					if (!face[dy][dx]) face[dy][dx] = 0xff110d18;
			CGFloat u = 17.0 * x / w, v = 21.0 * y / h;
			CGFloat front = v + 0.71 * u - 0.018 * u * u - 16.55 + 1.2 * press;
			CGFloat grain = (order[(y % 4) * 4 + x % 4] + 0.5) / 16;
			CGFloat s = fmin(1, fmax(0, (u + 0.214 * v - 3.4) / 14.6));
			face[y + FaceTip][x + FaceTip] = front + (0.5 - grain) * 8 < 0 ? 0xfffffaf2 :
				s < 0.52 ? Mix(0xffb46e, 0xff929c, s / 0.52) : Mix(0xff929c, 0xff7bef, (s - 0.52) / 0.48);
		}
	}
	CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
	CGDataProviderRef provider = CGDataProviderCreateWithData(NULL, face, sizeof pixels[press], NULL);
	images[press] = CGImageCreate(FaceWidth, FaceHeight, 8, 32, sizeof face[0], space,
		kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst, provider, NULL, false, kCGRenderingIntentDefault);
	CGDataProviderRelease(provider);
	CGColorSpaceRelease(space);
	return images[press];
}

static void Color(CGContextRef c, uint32_t rgb) {
	CGContextSetRGBFillColor(c, (rgb >> 16) / 255., ((rgb >> 8) & 255) / 255., (rgb & 255) / 255., 1);
}

static void Corona(CGContextRef c, CGFloat t) {
	static CGGradientRef glow;
	if (!glow) {
		CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
		const CGFloat stops[] = {1,133/255.,44/255.,0, 1,118/255.,89/255.,131/255., 1,118/255.,185/255.,0};
		glow = CGGradientCreateWithColorComponents(space, stops, NULL, 3);
		CGColorSpaceRelease(space);
	}
	CGContextSaveGState(c);
	CGContextSetAlpha(c, 1 - t);
	CGFloat r = 14 - 10 * pow(1 - t, 3), radius = round(r);
	CGContextDrawRadialGradient(c, glow, CGPointZero, r - 3, CGPointZero, r + 3, 0);
	static const uint32_t orbit[] = {0xf1a461, 0xed8b67, 0xed797c, 0xed7199, 0xed6ab1, 0xdf68cc};
	for (int i = 0; i < 36; i++) {
		if (i % 9 == 0 || (i % 2 && i / 37.0 < t)) continue;
		CGFloat a = i * M_PI / 18, d = radius + (i % 3 == 1);
		CGFloat x = floor(cos(a) * d + 0.5), y = floor(sin(a) * d + 0.5);
		int band = round((x + 9 + (y + 5) * 0.18) * 5 / 19);
		Color(c, orbit[MAX(0, MIN(5, band))]);
		CGContextFillRect(c, CGRectMake(x, y, 1, 1));
		if (i % 3 == 1)
			CGContextFillRect(c, CGRectMake(floor(cos(a) * (d + 2) + 0.5), floor(sin(a) * (d + 2) + 0.5), 1, 1));
	}
	// Three marks straddle the ring, with a dark outer and light inner edge.
	static const uint32_t ticks[] = {0xffbd71, 0xff78bd, 0xff79e6};
	static const uint32_t shadows[] = {0xc65a32, 0xb73c62, 0xb83e8d};
	int length = (int)round(3 * (1 - t)) + 1;
	CGFloat y = -radius - ceil(length / 2.0);
	CGContextRotateCTM(c, -M_PI_2);
	for (int i = 0; i < 3; i++) {
		// Each cell gets the fade once, including the two caps.
		for (int step = 0; step < length; step++) {
			Color(c, step == 0 ? shadows[i] : step == length - 1 && t < 0.52 ? 0xfff3d6 : ticks[i]);
			CGContextFillRect(c, CGRectMake(-1, y + step, 2, 1));
		}
		CGContextRotateCTM(c, M_PI_2);
	}
	CGContextRestoreGState(c);
}

@interface CursorView : NSView
@property(nonatomic) CGFloat press;
@property(nonatomic) CGFloat r0, r1, r2;
@end
@implementation CursorView
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)drawRect:(NSRect)dirty {
	CGContextRef c = NSGraphicsContext.currentContext.CGContext;
	CGContextSaveGState(c);
	CGContextTranslateCTM(c, Hotspot, Hotspot);
	CGContextSetShouldAntialias(c, false);
	CGFloat ripples[] = {self.r0, self.r1, self.r2};
	for (int i = 0; i < 3; i++)
		if (ripples[i] >= 0) Corona(c, ripples[i]);
	// The first interior pixel stays at the hotspot. CGImage rows run
	// opposite the flipped view, and the outline extends one point past it.
	CGContextScaleCTM(c, 1, -1);
	CGContextSetInterpolationQuality(c, kCGInterpolationNone);
	int press = (int)round(fmax(0, fmin(1, self.press)) * 4);
	CGContextDrawImage(c, CGRectMake(-FaceTip, FaceTip - FaceHeight, FaceWidth, FaceHeight), Face(press));
	CGContextRestoreGState(c);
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
