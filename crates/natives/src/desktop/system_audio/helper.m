// Private one-shot system-output helper. Stdout is an inherited local pipe;
// no window frames, microphone, network, or recording file. Parent owns and
// reaps this process. Refuse an absent OS grant rather than requesting it.
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <AudioToolbox/AudioToolbox.h>
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>

// Every write and the soft exits run on this serial queue, so stdout only
// ever ends on a whole stereo frame.
static dispatch_queue_t samples;
static size_t framesRemaining, framesWritten;
// ScreenCaptureKit delivers nothing while the mix is silent. Silent stretches
// are measured on the host clock from the stream start (origin) and between
// packet timestamps (anchor), so the export keeps real time.
static BOOL started, anchored;
static CMTime origin, anchorTime;
static size_t anchorFrame;
static const size_t GapFrames = 48; // 1 ms of timestamp jitter is not silence

static void WritePCM(const int16_t *pcm, size_t bytes) {
	const uint8_t *p = (const uint8_t *)pcm;
	while (bytes) {
		ssize_t n = write(STDOUT_FILENO, p, bytes);
		if (n < 0 && errno == EINTR) continue;
		if (n <= 0) _exit(74);
		p += n; bytes -= n;
	}
}

static CMTime HostNow(void) { return CMClockGetTime(CMClockGetHostTimeClock()); }

static size_t FramesSince(CMTime from, CMTime to) {
	double seconds = CMTimeGetSeconds(CMTimeSubtract(to, from));
	return isfinite(seconds) && seconds > 0 ? (size_t)llround(seconds * 48000) : 0;
}

static void Start(void) {
	if (!started) { started = YES; origin = HostNow(); }
}

static void FillTo(size_t frame) {
	if (frame <= framesWritten + GapFrames) return;
	static const int16_t zeros[2048];
	size_t frames = MIN(frame - framesWritten, framesRemaining);
	for (size_t n; frames; frames -= n) {
		n = MIN((size_t)1024, frames);
		WritePCM(zeros, n * 4);
		framesWritten += n; framesRemaining -= n;
	}
	if (!framesRemaining) _exit(0);
}

// Stop or deadline: trailing silence through now, then a clean end.
static void Finish(void) {
	if (started) FillTo(FramesSince(origin, HostNow()));
	_exit(0);
}

@interface AudioOutput : NSObject <SCStreamOutput, SCStreamDelegate>
@end
@implementation AudioOutput
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { _exit(74); }
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
	if (type != SCStreamOutputTypeAudio || !CMSampleBufferDataIsReady(sample)) return;
	const AudioStreamBasicDescription *fmt = CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(sample));
	if (!fmt || fmt->mFormatID != kAudioFormatLinearPCM || !(fmt->mFormatFlags & kAudioFormatFlagIsFloat) ||
		(fmt->mFormatFlags & kAudioFormatFlagIsBigEndian) || fmt->mBitsPerChannel != 32 || fmt->mChannelsPerFrame != 2 || fmt->mSampleRate != 48000) _exit(65);
	BOOL planar = !!(fmt->mFormatFlags & kAudioFormatFlagIsNonInterleaved);
	if (fmt->mBytesPerFrame != (planar ? 4 : 8)) _exit(65);
	struct { UInt32 mNumberBuffers; AudioBuffer mBuffers[2]; } list;
	CMBlockBufferRef block = NULL;
	if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, NULL, (AudioBufferList *)&list,
		sizeof(list), NULL, NULL, kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &block) != noErr) _exit(65);
	CMItemCount frames = CMSampleBufferGetNumSamples(sample);
	if (frames < 0 || list.mNumberBuffers != (planar ? 2 : 1)) _exit(65);
	for (UInt32 b = 0; b < list.mNumberBuffers; ++b) {
		AudioBuffer buf = list.mBuffers[b];
		if (!buf.mData || buf.mNumberChannels != (planar ? 1 : 2) || frames > buf.mDataByteSize / fmt->mBytesPerFrame) _exit(65);
	}
	CMTime pts = CMSampleBufferGetPresentationTimeStamp(sample);
	Start();
	if (CMTIME_IS_NUMERIC(pts)) {
		if (!anchored) {
			// The first packet is placed by its arrival; later ones by timestamp
			// differences only, whatever clock the stream stamps them with.
			anchored = YES; anchorTime = pts;
			size_t arrived = FramesSince(origin, HostNow());
			anchorFrame = arrived > (size_t)frames ? arrived - (size_t)frames : 0;
		}
		FillTo(anchorFrame + FramesSince(anchorTime, pts));
	}
	frames = MIN(frames, (CMItemCount)framesRemaining);
	const float *left = list.mBuffers[0].mData;
	const float *right = planar ? list.mBuffers[1].mData : left + 1;
	size_t stride = planar ? 1 : 2;
	int16_t pcm[2048];
	for (CMItemCount start = 0; start < frames;) {
		size_t n = MIN((CMItemCount)1024, frames - start);
		for (size_t i = 0; i < n; ++i) {
			size_t j = stride * (start + i);
			pcm[2*i] = (int16_t)lrintf(fminf(32767, fmaxf(-32768, left[j] * 32768)));
			pcm[2*i+1] = (int16_t)lrintf(fminf(32767, fmaxf(-32768, right[j] * 32768)));
		}
		WritePCM(pcm, n * 4); start += n;
	}
	if (block) CFRelease(block);
	framesRemaining -= frames; framesWritten += frames;
	if (!framesRemaining) _exit(0);
}
@end

static SCStream *activeStream;
static AudioOutput *output;
int main(int argc, const char **argv) {
	@autoreleasepool {
		if (argc != 3) return 64;
		char *end = NULL;
		unsigned long ms = strtoul(argv[1], &end, 10);
		if (*end || !ms || ms > 300000) return 64;
		framesRemaining = strtoul(argv[2], &end, 10);
		// The parent's watchdog deadline may already have consumed a few ms of
		// startup time. The independent frame limit is for the original consent.
		if (*end || !framesRemaining || framesRemaining > 300000UL * 48) return 64;
		samples = dispatch_queue_create("omp.system-audio", DISPATCH_QUEUE_SERIAL);
		// Deadline, or the parent closing stdin (stop, or its exit): pad the
		// silence through now and end. The hard watchdog enforces the lifetime
		// even if a write blocks because the parent's reader is suspended.
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)ms * NSEC_PER_MSEC), samples, ^{ Finish(); });
		dispatch_queue_t watchdog = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, ((int64_t)ms + 2000) * NSEC_PER_MSEC), watchdog, ^{ _exit(0); });
		dispatch_source_t __attribute__((objc_precise_lifetime)) lifetime =
			dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, samples);
		dispatch_source_set_event_handler(lifetime, ^{ Finish(); });
		dispatch_resume(lifetime);
		if (!CGPreflightScreenCaptureAccess()) return 77;
		if (@available(macOS 13.0, *)) {
			[SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *content, NSError *error) {
				if (error || !content.displays.firstObject) _exit(69);
				SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:content.displays.firstObject excludingWindows:@[]];
				SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
				config.capturesAudio = YES; config.excludesCurrentProcessAudio = NO;
				config.sampleRate = 48000; config.channelCount = 2;
				config.width = 2; config.height = 2;
				output = [AudioOutput new];
				activeStream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
				NSError *attachError = nil;
				if (![activeStream addStreamOutput:output type:SCStreamOutputTypeAudio sampleHandlerQueue:samples error:&attachError]) _exit(74);
				[activeStream startCaptureWithCompletionHandler:^(NSError *startError) {
					if (startError) _exit(74);
					dispatch_async(samples, ^{ Start(); });
				}];
			}];
			dispatch_main();
		}
		return 69;
	}
}
