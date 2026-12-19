// The agent cursor overlay: a click-through, nonactivating panel that draws
// the frames the addon streams on stdin. It never takes input, focus or key
// status, never moves the real pointer and reads no pixels.
//
// stdin: 8 floats [op, x, y, opacity, press, r0, r1, r2] in global points,
// then 3 uint32s [target, owner, anchor], all little endian. A zero owner
// denotes display input. Op 1 places a new cue, 3 refreshes it, 2 hides and
// acknowledges once off screen. Negative ripples are absent. EOF exits.
// Op 4 selects [op, dark, a, b, c, ...], using -1 for the warm palette.
// Op 5 sets a drag's marks: [op, count, left, top, right, bottom, ...], then
// count 8-byte marks (int16 x, int16 y in points from the hotspot, uint32
// 0xAARRGGBB straight alpha), drawn in order over the rings and under the
// arrow; the panel spans left..right by top..bottom around the hotspot.
// stdout: five ready bytes after launch (flags: bit 1 the user asked for
// reduced motion, bit 2 ScreenCaptureKit display capture; then the panel's
// window number), then one byte per hide.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <fcntl.h>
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

// One helper per overlay. Only the main thread reads or replaces its art.
static BOOL dark, tinted;
static const uint32_t Paper = 0xfffffaf2, Ink = 0x1c1523, Highlight = 0xfff3d6;
static const uint32_t Pass[] = {0xffb46e, 0xff929c, 0xff7bef};
static uint32_t tint[3], tickShadows[3], orbitColors[3];
static CGImageRef images[5];
static CGGradientRef glow;
// The drag's marks and the panel's bounds around the hotspot, in points.
enum { MaxMarks = 4096 };
static NSData *marks;
static CGFloat extentLeft, extentTop, extentRight, extentBottom;

static void SetMarks(const float *r, NSData *data) {
	marks = data;
	extentLeft = r[2]; extentTop = r[3]; extentRight = r[4]; extentBottom = r[5];
}

static void SetAppearance(const float *r) {
	dark = r[1] != 0;
	tinted = r[2] >= 0;
	if (tinted) {
		for (int i = 0; i < 3; i++) {
			tint[i] = (uint32_t)r[2 + i];
			tickShadows[i] = Mix(tint[i], Ink, 0.4);
			orbitColors[i] = Mix(tint[i], Ink, 0.1);
		}
	}
	for (int i = 0; i < 5; i++) {
		if (images[i]) CGImageRelease(images[i]);
		images[i] = NULL;
	}
	if (glow) CGGradientRelease(glow);
	glow = NULL;
}

// Lift dark rim cells to 7:1 against #110d18, matching canvas byte rounding.
static uint32_t GuardRim(uint32_t fill) {
	static double linear[256];
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		for (int i = 0; i < 256; i++) {
			double c = i / 255.;
			linear[i] = c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
		}
	});
	uint32_t pixel = fill;
	for (int step = 1; step <= 32; step++) {
		double luminance = 0.2126 * linear[(pixel >> 16) & 255] +
			0.7152 * linear[(pixel >> 8) & 255] + 0.0722 * linear[pixel & 255];
		if (luminance >= 0.3331076403646408) break;
		pixel = 0xff000000;
		for (int shift = 0; shift < 24; shift += 8) {
			int from = (fill >> shift) & 255, to = (Paper >> shift) & 255;
			pixel |= (uint32_t)nearbyint(from + (to - from) * step / 32.) << shift;
		}
	}
	return pixel;
}

static CGImageRef Face(int press) {
	static const char *const rows[] = {
		"##", "###", "####", "######", "#######", "########", "##########",
		"###########", "############", "##############", "###############",
		"################", "##################", "##########", "##########",
		"#####.#####", "####..#####", "###....#####", "#......#####",
		"........#####", "........#####", ".........#####"
	};
	static const int order[] = {0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5};
	if (images[press]) return images[press];
	// The image provider owns these pixels even if the palette changes
	// while Core Graphics is still using the previous image.
	NSMutableData *pixels = [NSMutableData dataWithLength:FaceHeight * FaceWidth * sizeof(uint32_t)];
	uint32_t (*face)[FaceWidth] = pixels.mutableBytes;
	BOOL mask[FaceHeight][FaceWidth] = {};
	const uint32_t *fill = tinted ? tint : Pass;
	static const uint32_t shadows[] = {0xc65a32, 0xb73c62, 0xb83e8d, 0x7e357d};
	CGFloat k = 1 - 0.13 * press / 4;
	int w = round(18 * k) - 1, h = round(22 * k) - 1;
	for (int j = 0; j < 22; j++) {
		for (int i = 0; rows[j][i]; i++) {
			if (rows[j][i] != '#') continue;
			int x = round(i * w / 17.0), y = round(j * h / 21.0);
			mask[y + 1][x + 1] = YES;
			// Outline after compression so no edge drops out at 1x.
			for (int dy = y + FaceTip - 1; dy <= y + FaceTip + 1; dy++)
				for (int dx = x + FaceTip - 1; dx <= x + FaceTip + 1; dx++)
					face[dy][dx] = 0xff110d18;
		}
	}
	for (int y = 0; y <= h; y++) {
		for (int x = 0; x <= w; x++) {
			if (!mask[y + 1][x + 1]) continue;
			CGFloat u = 17.0 * x / w, v = 21.0 * y / h;
			CGFloat front = v + 0.71 * u - 0.018 * u * u - 16.55 + 1.2 * press;
			CGFloat grain = (order[(y % 4) * 4 + x % 4] + 0.5) / 16;
			CGFloat s = fmin(1, fmax(0, (u + 0.214 * v - 3.4) / 14.6));
			CGFloat d = front + (0.5 - grain) * 8;
			uint32_t *pixel = &face[y + FaceTip][x + FaceTip];
			if (dark ? y + 1 + 0.58 * (x + 1) <= 7.5 : d < 0) {
				*pixel = Paper;
				continue;
			}
			*pixel = s < 0.52 ? Mix(fill[0], fill[1], s / 0.52) : Mix(fill[1], fill[2], (s - 0.52) / 0.48);
			if (!dark) continue;
			BOOL rim = NO;
			for (int j = y; j <= y + 2; j++)
				for (int i = x; i <= x + 2; i++)
					if (!mask[j][i]) rim = YES;
			if (rim) {
				*pixel = v < 7 ? (0xff000000 | Highlight) : GuardRim(*pixel);
			} else if (d <= -0.6) {
				*pixel = 0xff000000 | Ink;
			} else if (d < 3.5) {
				*pixel = tinted ? Mix(*pixel, Ink, 0.4) : (0xff000000 | shadows[MIN(3, (int)u / 4)]);
			}
		}
	}
	CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
	CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)pixels);
	images[press] = CGImageCreate(FaceWidth, FaceHeight, 8, 32, sizeof face[0], space,
		kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst, provider, NULL, false, kCGRenderingIntentDefault);
	CGDataProviderRelease(provider);
	CGColorSpaceRelease(space);
	return images[press];
}

static void Color(CGContextRef c, uint32_t rgb) {
	CGContextSetRGBFillColor(c, ((rgb >> 16) & 255) / 255., ((rgb >> 8) & 255) / 255., (rgb & 255) / 255., 1);
}

static void Corona(CGContextRef c, CGFloat t) {
	if (!glow) {
		CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
		static const uint32_t halo[] = {0xff852c, 0xff7659, 0xff76b9};
		CGFloat stops[12];
		for (int i = 0; i < 3; i++) {
			uint32_t rgb = tinted ? tint[i] : halo[i];
			stops[i * 4] = (rgb >> 16) / 255.;
			stops[i * 4 + 1] = ((rgb >> 8) & 255) / 255.;
			stops[i * 4 + 2] = (rgb & 255) / 255.;
			stops[i * 4 + 3] = i == 1 ? 131/255. : 0;
		}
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
		int last = tinted ? 2 : 5;
		int band = round((x + 9 + (y + 5) * 0.18) * last / 19);
		Color(c, (tinted ? orbitColors : orbit)[MAX(0, MIN(last, band))]);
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
		uint32_t shadow = tinted ? tickShadows[i] : shadows[i], tick = tinted ? tint[i] : ticks[i];
		// Each cell gets the fade once, including the two caps.
		for (int step = 0; step < length; step++) {
			Color(c, step == 0 ? shadow : step == length - 1 && t < 0.52 ? Highlight : tick);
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
	CGContextTranslateCTM(c, -extentLeft, -extentTop);
	CGContextSetShouldAntialias(c, false);
	CGFloat ripples[] = {self.r0, self.r1, self.r2};
	for (int i = 0; i < 3; i++)
		if (ripples[i] >= 0) Corona(c, ripples[i]);
	const uint8_t *mark = marks.bytes;
	for (NSUInteger i = 0; i < marks.length / 8; i++, mark += 8) {
		int16_t x = (int16_t)(mark[0] | mark[1] << 8), y = (int16_t)(mark[2] | mark[3] << 8);
		CGContextSetRGBFillColor(c, mark[6] / 255., mark[5] / 255., mark[4] / 255., mark[7] / 255.);
		CGContextFillRect(c, CGRectMake(x, y, 1, 1));
	}
	// The first interior pixel stays at the hotspot. CGImage rows run
	// opposite the flipped view, and the outline extends one point past it.
	CGContextScaleCTM(c, 1, -1);
	CGContextSetInterpolationQuality(c, kCGInterpolationNone);
	int press = (int)round(fmax(0, fmin(1, self.press)) * 4);
	CGContextDrawImage(c, CGRectMake(-FaceTip, FaceTip - FaceHeight, FaceWidth, FaceHeight), Face(press));
	CGContextRestoreGState(c);
}
@end

typedef struct { float v[8]; uint32_t target, owner, anchor; } Record;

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
	if (r.v[0] == 3 && anchored && CGPointEqualToPoint(at, lastPoint)) {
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
	CGPoint at = CGPointMake(r[1], r[2]);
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
		panel.alphaValue = r[3];
	}
	if (round(view.press * 4) != round(r[4] * 4) || view.r0 != r[5] || view.r1 != r[6] || view.r2 != r[7]) {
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
		// Until a drag grows it, the panel is the arrow's own cell.
		extentLeft = extentTop = -Hotspot;
		extentRight = extentBottom = Side - Hotspot;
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
			// This loop never returns to the thread's own pool: drain per record.
			for (;;) @autoreleasepool {
				Record record;
				ReadAll(&record, sizeof record);
				NSMutableData *payload = nil;
				if (record.v[0] == 5) {
					float count = record.v[1];
					if (!(count >= 0 && count <= MaxMarks)) Exit();
					payload = [[NSMutableData alloc] initWithLength:(NSUInteger)count * 8];
					ReadAll(payload.mutableBytes, payload.length);
				}
				dispatch_async(dispatch_get_main_queue(), ^{
					if (record.v[0] == 1 || record.v[0] == 3) Show(record);
					else if (record.v[0] == 2) Hide();
					else if (record.v[0] == 4) {
						SetAppearance(record.v);
						view.needsDisplay = YES;
					} else if (record.v[0] == 5) {
						SetMarks(record.v, payload);
						view.needsDisplay = YES;
					} else Exit();
				});
			}
		}];
		[NSApp run];
	}
	return 0;
}
