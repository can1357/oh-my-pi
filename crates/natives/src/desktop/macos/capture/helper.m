// Persistent capture-only worker: one JSON request line, then a JSON header and
// tightly packed premultiplied RGBA bytes for each requested image. AppKit owns
// the main run loop; no window is created and no temporary image file is used.
#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreMedia/CoreMedia.h>
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

// An on-screen window that lies wholly on `display` is cropped from it at
// `sourceRect` (display-local points). Any other window (spanning displays,
// partly off screen, or not on screen) is captured on its own instead.
static BOOL WindowCaptureDisplay(CGRect window, BOOL onScreen, CGRect display, CGRect *sourceRect) {
	if (!onScreen || CGRectIsEmpty(window) || !CGRectContainsRect(display, window)) return NO;
	*sourceRect = CGRectOffset(window, -display.origin.x, -display.origin.y);
	return YES;
}

static BOOL WriteAll(const void *bytes, size_t count) {
	const uint8_t *cursor = bytes;
	while (count) {
		ssize_t written = write(STDOUT_FILENO, cursor, count);
		if (written < 0 && errno == EINTR) continue;
		if (written <= 0) return NO;
		cursor += written;
		count -= (size_t)written;
	}
	return YES;
}

static void Header(NSDictionary *value) {
	NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:NULL];
	if (!data || !WriteAll(data.bytes, data.length) || !WriteAll("\n", 1)) _exit(74);
}

static void Failure(NSString *code, NSString *message) {
	Header(@{ @"kind": @"error", @"code": code, @"error": message ?: @"Native capture failed" });
}

static NSArray<SCWindow *> *Listed(SCShareableContent *content, NSArray *ids) API_AVAILABLE(macos(14.0));

// The on-screen windows of `content` named in `ids` (validated window numbers).
static NSArray<SCWindow *> *Listed(SCShareableContent *content, NSArray *ids) {
	NSMutableArray<SCWindow *> *windows = [NSMutableArray array];
	for (SCWindow *window in ids.count ? content.windows : @[]) {
		if (window.isOnScreen && [ids containsObject:@(window.windowID)]) [windows addObject:window];
	}
	return windows;
}

static BOOL HasTargets(SCShareableContent *content, NSArray *requests) API_AVAILABLE(macos(14.0));

static void CaptureNext(SCShareableContent *content, BOOL mayRefetch, NSArray *requests, NSArray *related,
	NSArray *exclude, NSUInteger index, uint64_t maxPixels, dispatch_block_t done) API_AVAILABLE(macos(14.0));

static void CaptureNext(SCShareableContent *content, BOOL mayRefetch, NSArray *requests, NSArray *related,
	NSArray *exclude, NSUInteger index, uint64_t maxPixels, dispatch_block_t done) {
	if (index == requests.count) { done(); return; }
	NSDictionary *request = requests[index];
	NSString *kind = request[@"kind"];
	uint32_t identifier = [request[@"id"] unsignedIntValue];
	SCContentFilter *filter = nil;
	CGRect bounds = CGRectZero;
	CGRect sourceRect = CGRectZero;
	BOOL windowCapture = [kind isEqualToString:@"window"];
	if (windowCapture) {
		for (SCWindow *window in content.windows) {
			if (window.windowID != identifier) continue;
			bounds = window.frame;
			// The independent filter draws the window with its child windows and
			// shrinks them all into the image when a sheet extends past the frame;
			// a display crop keeps the frame's geometry. Only the independent
			// filter has the pixels of a window spanning displays or off screen.
			// `related` names the owner's transient surfaces over the window (open
			// menus, pop-up lists, tooltips): the display-bound filter composites
			// them in WindowServer order, clipped to the window's frame.
			NSMutableArray<SCWindow *> *included = [NSMutableArray arrayWithObject:window];
			for (SCWindow *surface in window.owningApplication ? Listed(content, related) : @[]) {
				if (surface.windowID != identifier && ![exclude containsObject:@(surface.windowID)] &&
					surface.owningApplication.processID == window.owningApplication.processID)
					[included addObject:surface];
			}
			for (SCDisplay *display in content.displays) {
				if (!WindowCaptureDisplay(window.frame, window.isOnScreen, display.frame, &sourceRect)) continue;
				filter = [[SCContentFilter alloc] initWithDisplay:display includingWindows:included];
				break;
			}
			if (!filter) filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:window];
			break;
		}
	} else {
		for (SCDisplay *display in content.displays) {
			if (display.displayID != identifier) continue;
			filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:Listed(content, exclude)];
			bounds = display.frame;
			break;
		}
	}
	if (!filter) {
		Failure(windowCapture ? @"WindowNotFound" : @"InvalidTarget", @"Capture target is no longer available");
		done(); return;
	}
	CGSize captureSize = CGRectIsEmpty(sourceRect) ? filter.contentRect.size : sourceRect.size;
	// Clicks map the image onto the window's whole frame. On macOS 26.7.3 an
	// independent filter made from the on-screen list was seen to cover only the
	// part of the window on a display; one from the full list covered all of it
	// there. The full list is tried once; the capture goes ahead even if that
	// fetch fails or its size differs too.
	if (mayRefetch && windowCapture && (fabs(captureSize.width - bounds.size.width) >= 1 ||
		fabs(captureSize.height - bounds.size.height) >= 1)) {
		[SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *full, NSError *error) {
			BOOL usable = !error && full && HasTargets(full, requests);
			CaptureNext(usable ? full : content, NO, requests, related, exclude, index, maxPixels, done);
		}];
		return;
	}
	double width = ceil(captureSize.width * filter.pointPixelScale);
	double height = ceil(captureSize.height * filter.pointPixelScale);
	if (!isfinite(width) || !isfinite(height) || width < 1 || height < 1 ||
		width > UINT32_MAX || height > UINT32_MAX || width * height > maxPixels) {
		Failure(@"CaptureFailed", @"Native screenshot dimensions exceed the safety limit");
		done(); return;
	}
	SCStreamConfiguration *configuration = [SCStreamConfiguration new];
	configuration.width = (size_t)width;
	configuration.height = (size_t)height;
	if (!CGRectIsEmpty(sourceRect)) configuration.sourceRect = sourceRect;
	configuration.pixelFormat = kCVPixelFormatType_32BGRA;
	configuration.colorSpaceName = kCGColorSpaceSRGB;
	configuration.showsCursor = NO;
	configuration.ignoreShadowsSingleWindow = YES;
	configuration.ignoreGlobalClipSingleWindow = YES;
	if (windowCapture) {
		// On macOS 26 the independent filter keeps the shadow's extent unless the
		// display flag is set too, and shrinks the window to fit it into the
		// frame-sized image. Its backing scale can differ from pointPixelScale
		// (larger part on a display of another scale), so fit fills the frame.
		configuration.ignoreShadowsDisplay = YES;
		configuration.scalesToFit = YES;
	}
	[SCScreenshotManager captureImageWithFilter:filter configuration:configuration completionHandler:^(CGImageRef image, NSError *error) {
		@autoreleasepool {
			if (error || !image) {
				Failure(error.code == -3801 || error.code == -3803 ? @"PermissionDenied" : @"CaptureFailed",
					error.localizedDescription ?: @"ScreenCaptureKit returned no image");
				done(); return;
			}
			size_t pixelWidth = CGImageGetWidth(image), pixelHeight = CGImageGetHeight(image);
			if (!pixelWidth || !pixelHeight || pixelWidth > UINT32_MAX || pixelHeight > UINT32_MAX ||
				pixelWidth > maxPixels / pixelHeight || pixelWidth > SIZE_MAX / 4 / pixelHeight) {
				Failure(@"CaptureFailed", @"Native screenshot buffer exceeds the safety limit");
				done(); return;
			}
			size_t stride = pixelWidth * 4, length = stride * pixelHeight;
			NSMutableData *pixels = [NSMutableData dataWithLength:length];
			CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
			CGContextRef bitmap = space ? CGBitmapContextCreate(pixels.mutableBytes, pixelWidth, pixelHeight, 8, stride,
				space, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big) : NULL;
			if (space) CGColorSpaceRelease(space);
			if (!bitmap) {
				Failure(@"CaptureFailed", @"Could not create the screenshot pixel buffer");
				done(); return;
			}
			CGContextDrawImage(bitmap, CGRectMake(0, 0, pixelWidth, pixelHeight), image);
			CGContextRelease(bitmap);
			Header(@{ @"kind": @"frame", @"index": @(index), @"width": @(pixelWidth), @"height": @(pixelHeight),
				@"byteLength": @(length), @"bounds": @{ @"x": @(bounds.origin.x), @"y": @(bounds.origin.y),
					@"width": @(bounds.size.width), @"height": @(bounds.size.height) } });
			if (!WriteAll(pixels.bytes, pixels.length)) _exit(74);
			CaptureNext(content, mayRefetch, requests, related, exclude, index + 1, maxPixels, done);
		}
	}];
}

static BOOL HasTargets(SCShareableContent *content, NSArray *requests) {
	for (NSDictionary *request in requests) {
		uint32_t identifier = [request[@"id"] unsignedIntValue];
		BOOL found = NO;
		if ([request[@"kind"] isEqualToString:@"window"]) {
			for (SCWindow *window in content.windows) if ((found = window.windowID == identifier)) break;
		} else {
			for (SCDisplay *display in content.displays) if ((found = display.displayID == identifier)) break;
		}
		if (!found) return NO;
	}
	return YES;
}

static void FetchAndCapture(BOOL onScreenOnly, NSArray *requests, NSArray *related, NSArray *exclude,
	uint64_t maxPixels, dispatch_block_t done) API_AVAILABLE(macos(14.0));

// The on-screen list is a fraction of the full one, which also holds every
// minimized, other-Space and hidden-app window; the full list is fetched only
// when the on-screen fetch fails or omits a target.
static void FetchAndCapture(BOOL onScreenOnly, NSArray *requests, NSArray *related, NSArray *exclude,
	uint64_t maxPixels, dispatch_block_t done) {
	[SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:onScreenOnly completionHandler:^(SCShareableContent *content, NSError *error) {
		if (onScreenOnly && (error || !content || !HasTargets(content, requests))) {
			FetchAndCapture(NO, requests, related, exclude, maxPixels, done); return;
		}
		if (error || !content) {
			Failure(error.code == -3801 || error.code == -3803 ? @"PermissionDenied" : @"CaptureFailed",
				error.localizedDescription ?: @"ScreenCaptureKit returned no shareable content");
			done(); return;
		}
		CaptureNext(content, onScreenOnly, requests, related, exclude, 0, maxPixels, done);
	}];
}

// A grant-bound read starts an SCStream with exactly one source, accepts
// one complete WindowServer frame, and stops it before the first pixel
// leaves this process. No stream, audio, or rolling buffer between reads.
@interface ExactSample : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, copy) dispatch_block_t done;
@property(nonatomic) CGRect bounds;
@property(nonatomic) size_t width;
@property(nonatomic) size_t height;
@property(nonatomic) BOOL finishing;
@property(atomic) BOOL sawVideoEffect;
- (void)fail:(NSError *)error;
@end

// One outstanding command on the private pipe. All changes are on main.
static ExactSample *activeSample;

static BOOL WriteSample(CMSampleBufferRef sample, CGRect bounds, size_t width, size_t height, NSNumber *ticks) {
	CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
	if (!image || CVPixelBufferGetPixelFormatType(image) != kCVPixelFormatType_32BGRA ||
		CVPixelBufferGetWidth(image) != width || CVPixelBufferGetHeight(image) != height ||
		CVPixelBufferGetBytesPerRow(image) < width * 4 ||
		CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return NO;
	const uint8_t *base = CVPixelBufferGetBaseAddress(image);
	size_t stride = CVPixelBufferGetBytesPerRow(image), row = width * 4;
	if (base) {
		Header(@{ @"kind": @"frame", @"index": @0, @"width": @(width), @"height": @(height),
			@"byteLength": @(row * height), @"displayTicks": ticks,
			@"bounds": @{ @"x": @(bounds.origin.x), @"y": @(bounds.origin.y),
				@"width": @(bounds.size.width), @"height": @(bounds.size.height) } });
		if (row == stride) {
			if (!WriteAll(base, row * height)) _exit(74);
		} else {
			for (size_t y = 0; y < height; ++y) if (!WriteAll(base + y * stride, row)) _exit(74);
		}
	}
	CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
	return base != NULL;
}

@implementation ExactSample
- (void)complete {
	self.stream = nil;
	activeSample = nil;
	self.done();
}
- (void)fail:(NSError *)error {
	if (self.finishing) return;
	self.finishing = YES;
	Failure(error.code == -3801 || error.code == -3803 ? @"PermissionDenied" : @"CaptureFailed",
		error.localizedDescription ?: @"Exact ScreenCaptureKit source stopped");
	[self complete];
}
- (void)outputVideoEffectDidStartForStream:(SCStream *)stream {
	self.sawVideoEffect = YES;
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
	dispatch_async(dispatch_get_main_queue(), ^{ [self fail:error]; });
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
	if (self.finishing || type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
	NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
	NSDictionary *info = attachments.firstObject;
	NSNumber *status = info[SCStreamFrameInfoStatus], *ticks = info[SCStreamFrameInfoDisplayTime];
	if (![status isKindOfClass:NSNumber.class]) return;
	SCFrameStatus state = (SCFrameStatus)status.integerValue;
	if (state == SCFrameStatusBlank || state == SCFrameStatusSuspended || state == SCFrameStatusStopped) {
		self.finishing = YES;
		[stream stopCaptureWithCompletionHandler:^(NSError *stopError) {
			dispatch_async(dispatch_get_main_queue(), ^{
				if (stopError) _exit(74);
				Failure(@"WindowUnavailable", @"The exact screen source was blank, suspended or stopped");
				[self complete];
			});
		}];
		return;
	}
	if (state != SCFrameStatusComplete || !CMSampleBufferDataIsReady(sample)) return;
	BOOL extraContent = NO;
	if (@available(macOS 14.2, *)) {
		id overlay = info[SCStreamFrameInfoPresenterOverlayContentRect];
		if (overlay) {
			CGRect area = CGRectZero;
			extraContent = ![overlay isKindOfClass:NSDictionary.class] ||
				!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)overlay, &area) || !CGRectIsEmpty(area);
		}
	}
	self.finishing = YES;
	CFRetain(sample);
	[stream stopCaptureWithCompletionHandler:^(NSError *error) {
		dispatch_async(dispatch_get_main_queue(), ^{
			// A failed stop is not a successful receipt. Exiting releases the OS
			// stream even if the framework could not acknowledge its teardown.
			if (error) _exit(74);
			if (extraContent || self.sawVideoEffect) {
				Failure(@"WindowUnavailable", @"A system video effect added content outside the requested source");
			} else if (![ticks isKindOfClass:NSNumber.class] || ticks.unsignedLongLongValue == 0 ||
				!WriteSample(sample, self.bounds, self.width, self.height, ticks)) {
				Failure(@"CaptureFailed", @"Invalid complete ScreenCaptureKit sample or missing WindowServer source time");
			}
			CFRelease(sample);
			[self complete];
		});
	}];
}
@end

static void ExactCapture(NSDictionary *target, NSDictionary *exact, NSArray *exclude, uint64_t maxPixels, dispatch_block_t done) {
	BOOL windowCapture = [target[@"kind"] isEqual:@"window"];
	NSArray *rect = exact[@"bounds"];
	if (![rect isKindOfClass:NSArray.class] || rect.count != 4 ||
		(windowCapture && ![exact[@"ownerPid"] isKindOfClass:NSNumber.class])) {
		Failure(@"InvalidTarget", @"Exact capture requires verified target bounds and window owner"); done(); return;
	}
	for (id v in rect) if (![v isKindOfClass:NSNumber.class] || !isfinite([v doubleValue])) {
		Failure(@"InvalidTarget", @"Invalid exact capture bounds"); done(); return;
	}
	CGRect expected = CGRectMake([rect[0] doubleValue], [rect[1] doubleValue], [rect[2] doubleValue], [rect[3] doubleValue]);
	uint32_t identifier = [target[@"id"] unsignedIntValue];
	[SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
		completionHandler:^(SCShareableContent *content, NSError *error) {
		dispatch_async(dispatch_get_main_queue(), ^{
			if (error || !content) {
				Failure(error.code == -3801 || error.code == -3803 ? @"PermissionDenied" : @"CaptureFailed",
					error.localizedDescription ?: @"No on-screen shareable content"); done(); return;
			}
			SCContentFilter *filter = nil;
			CGRect source = CGRectZero;
			SCStreamConfiguration *configuration = [SCStreamConfiguration new];
			if (windowCapture) {
				if (@available(macOS 14.2, *)) {
					for (SCWindow *window in content.windows) {
						if (window.windowID != identifier || !window.isOnScreen || !window.owningApplication ||
							window.owningApplication.processID != [exact[@"ownerPid"] intValue] ||
							!CGRectEqualToRect(expected, window.frame)) continue;
						for (SCDisplay *display in content.displays) {
							if (!WindowCaptureDisplay(expected, YES, display.frame, &source)) continue;
							// Including ONLY this window excludes desktop, Dock and
							// foreign windows. includeChildWindows applies to this
							// display-bound filter, not to desktopIndependentWindow.
							filter = [[SCContentFilter alloc] initWithDisplay:display includingWindows:@[window]];
							filter.includeMenuBar = NO;
							configuration.includeChildWindows = NO;
							break;
						}
						break;
					}
				} else {
					Failure(@"Unsupported", @"Cannot exclude child windows with this ScreenCaptureKit version"); done(); return;
				}
			} else {
				for (SCDisplay *display in content.displays) {
					if (display.displayID == identifier && CGRectEqualToRect(expected, display.frame)) {
						filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:Listed(content, exclude)]; break;
					}
				}
			}
			if (!filter) {
				Failure(@"WindowUnavailable", @"Exact shareable target changed or is not contained on one display"); done(); return;
			}
			double w = ceil(expected.size.width * filter.pointPixelScale), h = ceil(expected.size.height * filter.pointPixelScale);
			if (!isfinite(w) || !isfinite(h) || w < 1 || h < 1 || w * h > maxPixels) {
				Failure(@"CaptureFailed", @"Exact capture exceeds sample limit"); done(); return;
			}
			if (windowCapture) {
				configuration.sourceRect = source;
				configuration.ignoreShadowsDisplay = YES;
				configuration.scalesToFit = YES;
			}
			configuration.width = (size_t)w; configuration.height = (size_t)h;
			configuration.pixelFormat = kCVPixelFormatType_32BGRA;
			configuration.colorSpaceName = kCGColorSpaceSRGB;
			configuration.showsCursor = NO; configuration.capturesAudio = NO;
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 150000
			if (@available(macOS 15.0, *)) configuration.captureMicrophone = NO;
#endif
			configuration.queueDepth = 1;
			ExactSample *request = [ExactSample new];
			request.done = done; request.bounds = expected; request.width = (size_t)w; request.height = (size_t)h;
			request.stream = [[SCStream alloc] initWithFilter:filter configuration:configuration delegate:request];
			NSError *attach = nil;
			if (!request.stream || ![request.stream addStreamOutput:request type:SCStreamOutputTypeScreen
					sampleHandlerQueue:dispatch_get_main_queue() error:&attach]) {
				Failure(@"CaptureFailed", attach.localizedDescription ?: @"Could not attach exact source"); done(); return;
			}
			activeSample = request;
			[request.stream startCaptureWithCompletionHandler:^(NSError *start) {
				if (start) dispatch_async(dispatch_get_main_queue(), ^{ [request fail:start]; });
			}];
		});
	}];
}

static void Request(NSDictionary *request, dispatch_block_t done) {
	NSArray *targets = request[@"requests"];
	NSNumber *limit = request[@"maxPixels"];
	BOOL valid = [targets isKindOfClass:NSArray.class] && targets.count > 0 && targets.count <= 64 &&
		[limit isKindOfClass:NSNumber.class] && limit.unsignedLongLongValue > 0 && limit.unsignedLongLongValue <= 268435456;
	for (id target in valid ? targets : @[]) {
		if (![target isKindOfClass:NSDictionary.class]) { valid = NO; break; }
		id kind = target[@"kind"], identifier = target[@"id"];
		double number = [identifier isKindOfClass:NSNumber.class] ? [identifier doubleValue] : 0;
		if ((![@"window" isEqual:kind] && ![@"display" isEqual:kind]) || number < 1 || number > UINT32_MAX || floor(number) != number) {
			valid = NO; break;
		}
	}
	// `related`: transient surfaces composited over a window; `exclude`: this
	// process's annotation overlays, left out of every display image.
	id related = request[@"related"] ?: @[], exclude = request[@"exclude"] ?: @[];
	for (id list in @[related, exclude]) {
		if (![list isKindOfClass:NSArray.class] || [list count] > 64) { valid = NO; break; }
		for (id identifier in valid ? list : @[]) {
			double number = [identifier isKindOfClass:NSNumber.class] ? [identifier doubleValue] : 0;
			if (number < 1 || number > UINT32_MAX || floor(number) != number) { valid = NO; break; }
		}
	}
	if (!valid) { Failure(@"InvalidTarget", @"Malformed native capture request"); done(); return; }
	if (!CGPreflightScreenCaptureAccess()) {
		Failure(@"NotGranted", @"Screen Recording permission is not granted"); done(); return;
	}
	if (@available(macOS 14.0, *)) {
		if (request[@"exactSample"]) {
			if (targets.count != 1 || [related count] || ![request[@"exactSample"] isKindOfClass:NSDictionary.class] || limit.unsignedLongLongValue > 8192ULL * 4320) {
				Failure(@"InvalidTarget", @"Exact capture accepts one bounded target"); done(); return;
			}
			ExactCapture(targets.firstObject, request[@"exactSample"], exclude, limit.unsignedLongLongValue, done);
		} else {
			FetchAndCapture(YES, targets, related, exclude, limit.unsignedLongLongValue, done);
		}
	} else {
		Failure(@"Unsupported", @"ScreenCaptureKit capture worker requires macOS 14 or later"); done();
	}
}

int main(void) {
	@autoreleasepool {
		signal(SIGPIPE, SIG_IGN);
		[NSApplication sharedApplication];
		[NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
		(void)CGMainDisplayID();
		pid_t parent = getppid();
		__attribute__((objc_precise_lifetime)) dispatch_source_t death = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, (uintptr_t)parent,
			DISPATCH_PROC_EXIT, dispatch_get_main_queue());
		if (death) { dispatch_source_set_event_handler(death, ^{ _exit(0); }); dispatch_resume(death); }
		dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
			char *line = NULL;
			size_t capacity = 0;
			ssize_t length;
			while ((length = getline(&line, &capacity, stdin)) > 0) {
				@autoreleasepool {
					if (length > 65536) { Failure(@"InvalidTarget", @"Native capture request is too large"); break; }
					NSData *data = [NSData dataWithBytes:line length:(NSUInteger)length];
					id request = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
					if (![request isKindOfClass:NSDictionary.class]) { Failure(@"InvalidTarget", @"Invalid capture request JSON"); continue; }
					dispatch_semaphore_t completed = dispatch_semaphore_create(0);
					dispatch_async(dispatch_get_main_queue(), ^{ Request(request, ^{ dispatch_semaphore_signal(completed); }); });
					dispatch_semaphore_wait(completed, DISPATCH_TIME_FOREVER);
				}
			}
			free(line);
			_exit(0);
		});
		[NSApp run];
		return 0;
	}
}
