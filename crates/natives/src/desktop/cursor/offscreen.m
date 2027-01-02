// Exercise the real wire format and view without opening a window.
#define main cursor_main
#import "helper.m"
#undef main

int main(void) {
	@autoreleasepool {
		unsigned char ready[5] = {1};
		if (write(STDOUT_FILENO, ready, sizeof ready) != sizeof ready) return 1;
		view = [[CursorView alloc] initWithFrame:NSZeroRect];
		for (int scale = 2; scale >= 1; scale--) {
			Record r;
			ReadAll(&r, sizeof r);
			NSData *payload = ReadBitmap(r);
			if (scale == 2) {
				if (!payload || r.op != OpShow) return 2;
				SetBitmap(r, payload);
			} else if (payload || r.op != OpRefresh) return 3;

			// First the whole Retina sprite, then a clipped redraw on a 1x display.
			CGRect sprite = Sprite(CGPointMake(r.x, r.y));
			CGRect visible = scale == 2 ? sprite : CGRectIntersection(sprite, CGRectMake(130, 94, 30, 26));
			[view setFrameSize:visible.size];
			Position(sprite, visible);
			size_t w = visible.size.width * scale, h = visible.size.height * scale;
			CGContextRef c = CGBitmapContextCreate(NULL, w, h, 8, w * 4, srgb,
				kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst);
			if (!c) return 4;
			CGContextTranslateCTM(c, 0, h);
			CGContextScaleCTM(c, scale, -scale);
			CGContextTranslateCTM(c, -view.bounds.origin.x, -view.bounds.origin.y);
			NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithCGContext:c flipped:YES];
			[view drawRect:view.bounds];
			CGContextFlush(c);
			if (fwrite(CGBitmapContextGetData(c), 4, w * h, stdout) != w * h || fflush(stdout)) return 5;
			NSGraphicsContext.currentContext = nil;
			CGContextRelease(c);
		}
	}
	return 0;
}
