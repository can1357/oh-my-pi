// An independent main run loop: the addon worker cannot pump the host's
// AppKit queue. No activation, AX events, screen recording requests or input.
// The surface starts transparent; stdin then carries damage patches: a
// little-endian u32 header x,y,width,height in raster pixels followed by
// that many premultiplied RGBA8 rows.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/QuartzCore.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

@interface AnnotationPanel : NSPanel
@end
@implementation AnnotationPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

typedef struct {
	pid_t parent, owner;
	CGWindowID window;
	CGDirectDisplayID display;
	double scale;
	CGRect full, screen, part;
} Anchor;

static CGRect ReadRect(char **p) {
	return CGRectMake(strtod(p[0], NULL), strtod(p[1], NULL), strtod(p[2], NULL), strtod(p[3], NULL));
}
static CGRect Rounded(CGRect r) {
	return CGRectMake(round(r.origin.x), round(r.origin.y), round(r.size.width), round(r.size.height));
}
// Check public WindowServer metadata only. Fail closed on missing records;
// never pick the active window as a substitute. Use the same lock fact as Pi.
static BOOL Current(Anchor a, CGWindowID panel) {
	if (getppid() != a.parent || !CGPreflightScreenCaptureAccess() || !CGDisplayIsActive(a.display) || CGDisplayIsAsleep(a.display)) return NO;
	NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
	if (![session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue] || [session[@"CGSSessionScreenIsLocked"] boolValue]) return NO;
	CGRect bounds = CGDisplayBounds(a.display);
	CGDisplayModeRef mode = CGDisplayCopyDisplayMode(a.display);
	if (!mode) return NO;
	double scale = (double)CGDisplayModeGetPixelWidth(mode) / bounds.size.width;
	CGDisplayModeRelease(mode);
	if (!CGRectEqualToRect(bounds,a.screen) || fabs(scale-a.scale) > 1e-5) return NO;
	NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
	if (!rows) return NO;
	BOOL seen = panel == 0;
	for (NSDictionary *row in rows) {
		CGWindowID id = [row[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
		CGRect r;
		if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)row[(__bridge NSString *)kCGWindowBounds], &r)) return NO;
		if (id == panel) {
			if (!CGRectEqualToRect(Rounded(r),a.part)) return NO;
			seen = YES;
			if (!a.window) break;
			continue;
		}
		if (!a.window) continue;
		if (id == a.window) {
			return seen && [row[(__bridge NSString *)kCGWindowOwnerPID] intValue] == a.owner
				&& [row[(__bridge NSString *)kCGWindowLayer] intValue] == 0 && CGRectEqualToRect(Rounded(r),a.full);
		}
		// The panel sits directly above its window, so a window in front of both
		// covers the annotation too; only one that slips between them would wear it.
		if (panel && seen && [row[(__bridge NSString *)kCGWindowAlpha] doubleValue] > 0 && CGRectIntersectsRect(r,a.part)) return NO;
	}
	return !a.window && seen;
}

int main(int argc, char **argv) {
	@autoreleasepool {
		if (argc != 20) return 2;
		Anchor a = { .parent=atoi(argv[1]), .owner=atoi(argv[3]), .window=(CGWindowID)strtoul(argv[2],NULL,10),
			.display=(CGDirectDisplayID)strtoul(argv[4],NULL,10), .scale=strtod(argv[7],NULL),
			.full=ReadRect(argv+8), .screen=ReadRect(argv+12), .part=ReadRect(argv+16) };
		size_t w=strtoul(argv[5],NULL,10), h=strtoul(argv[6],NULL,10);
		if (!w || !h || w > (32*1024*1024)/h || !Current(a,0)) return 3;
		[NSApplication sharedApplication];
		if (![NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory]) return 4;
		uint8_t *raster = calloc(w*h, 4);
		CGColorSpaceRef srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
		CGContextRef surface = raster && srgb ? CGBitmapContextCreate(raster,w,h,8,w*4,srgb,kCGImageAlphaPremultipliedLast|kCGBitmapByteOrder32Big) : NULL;
		CGColorSpaceRelease(srgb);
		if (!surface) return 4;
		// Cocoa's y axis grows up from the *primary* display's lower edge,
		// not the lower edge of whichever screen currently has keyboard focus.
		CGRect frame = a.part;
		frame.origin.y = CGDisplayBounds(CGMainDisplayID()).size.height - CGRectGetMaxY(a.part);
		AnnotationPanel *p = [[AnnotationPanel alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
		p.releasedWhenClosed = NO;
		p.title = @"Pi annotation";
		p.opaque = NO; p.backgroundColor = NSColor.clearColor; p.hasShadow = NO;
		p.ignoresMouseEvents = YES; p.acceptsMouseMovedEvents = NO; p.hidesOnDeactivate = NO;
		p.becomesKeyOnlyIfNeeded = YES; p.movable = NO;
		p.collectionBehavior = NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorFullScreenAuxiliary;
		p.level = a.window ? NSNormalWindowLevel : NSFloatingWindowLevel;
		NSView *view = [[NSView alloc] initWithFrame:(NSRect){NSZeroPoint,frame.size}];
		view.wantsLayer = YES;
		CALayer *layer = view.layer;
		layer.actions = @{@"contents": [NSNull null]};
		layer.contentsGravity = @"resize"; // kCAGravityResize, without linking QuartzCore
		CGImageRef first = CGBitmapContextCreateImage(surface);
		layer.contents = (__bridge id)first;
		CGImageRelease(first);
		p.contentView = view;
		if (!Current(a,0)) return 3;
		[p orderWindow:NSWindowAbove relativeTo:a.window]; // never makeKeyAndOrderFront
		[p displayIfNeeded];
		CGWindowID number = (CGWindowID)p.windowNumber;
		// WindowServer commits the ordering asynchronously: until the run loop
		// turns, the panel is not listed above its window yet. Allow one second.
		BOOL placed = NO;
		for (int i = 0; i < 50 && !(placed = Current(a,number)); i++)
			[[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
		if (!placed || !p.isVisible || p.isKeyWindow || NSApp.active) return 3;
		// Ready, then the panel's window number for capture filters to exclude.
		unsigned char ready[5] = {1, number & 0xff, (number >> 8) & 0xff, (number >> 16) & 0xff, (number >> 24) & 0xff};
		if (write(STDOUT_FILENO,ready,5) != 5) return 4;
		dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE,0), ^{
			for (;;) {
				uint8_t head[16];
				if (fread(head,1,16,stdin) != 16) _exit(0);
				uint32_t r[4];
				for (int i = 0; i < 4; i++) r[i] = head[i*4] | head[i*4+1]<<8 | head[i*4+2]<<16 | (uint32_t)head[i*4+3]<<24;
				size_t x=r[0], y=r[1], pw=r[2], ph=r[3];
				if (!pw || !ph || x > w || pw > w-x || y > h || ph > h-y) _exit(4);
				uint8_t *patch = malloc(pw*ph*4);
				if (!patch || fread(patch,4,pw*ph,stdin) != pw*ph) _exit(0);
				dispatch_sync(dispatch_get_main_queue(), ^{
					for (size_t row = 0; row < ph; row++)
						memcpy(raster + ((y+row)*w + x)*4, patch + row*pw*4, pw*4);
					CGImageRef image = CGBitmapContextCreateImage(surface);
					layer.contents = (__bridge id)image;
					CGImageRelease(image);
				});
				free(patch);
			}
		});
		[NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *timer) {
			if (!p.isVisible || p.isKeyWindow || NSApp.active || !Current(a,number)) { [p orderOut:nil]; _exit(0); }
		}];
		[NSApp run];
	}
	return 0;
}
