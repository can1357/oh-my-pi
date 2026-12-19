// Draw the real view on the process's main thread, without launching the app.
#define main cursor_main
#import "helper.m"
#undef main

int main(void) {
	@autoreleasepool {
		extentLeft = extentTop = -Hotspot;
		extentRight = extentBottom = Side - Hotspot;
		NSRect rect = NSMakeRect(0, 0, Side, Side);
		CursorView *cursor = [[CursorView alloc] initWithFrame:rect];
		cursor.r0 = cursor.r1 = cursor.r2 = -1;
		CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
		CGContextRef c = CGBitmapContextCreate(NULL, Side, Side, 8, 4 * Side, space,
			kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst);
		CGColorSpaceRelease(space);
		if (!c) return 1;
		CGContextTranslateCTM(c, 0, Side);
		CGContextScaleCTM(c, 1, -1);
		NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithCGContext:c flipped:YES];
		for (int i = 0; i < 3; i++) {
			cursor.press = i != 0;
			if (i == 2) cursor.r0 = 0.5;
			CGContextClearRect(c, rect);
			[cursor drawRect:rect];
			CGContextFlush(c);
			if (fwrite(CGBitmapContextGetData(c), 4, Side * Side, stdout) != Side * Side) return 2;
		}
		NSGraphicsContext.currentContext = nil;
		CGContextRelease(c);
	}
	return 0;
}
