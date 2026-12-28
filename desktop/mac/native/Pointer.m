#import "Pointer.h"
#include <math.h>

/* Browsers take cursor images up to 128 pixels a side. */
static const CGFloat maxCursorImage = 128;

NSData *BDCursorMessage(BOOL drawn, NSString *image, int hx, int hy, double x, double y) {
    /* Written by hand: the node tells cursor messages by their first bytes. */
    NSMutableString *s = [NSMutableString stringWithFormat:@"{\"t\":\"cursor\",\"visible\":true,\"drawn\":%@",
                                                           drawn ? @"true" : @"false"];
    if (image) [s appendFormat:@",\"image\":\"%@\",\"hx\":%d,\"hy\":%d", image, hx, hy];
    if (x >= 0 && y >= 0) [s appendFormat:@",\"x\":%.4f,\"y\":%.4f", x, y];
    [s appendString:@"}"];
    return [s dataUsingEncoding:NSUTF8StringEncoding];
}

static NSBitmapImageRep *render(NSImage *image, NSInteger w, NSInteger h) {
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:w pixelsHigh:h
        bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSCalibratedRGBColorSpace
        bytesPerRow:0 bitsPerPixel:0];
    if (!rep) return nil;
    rep.size = NSMakeSize(w, h);
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
    [image drawInRect:NSMakeRect(0, 0, w, h) fromRect:NSZeroRect operation:NSCompositingOperationCopy fraction:1];
    [NSGraphicsContext restoreGraphicsState];
    return rep;
}

@implementation BDPointer {
    NSData *_pixels;
    NSString *_image;
    int _hx, _hy;
    /* What was last sent. */
    NSString *_sentImage;
    double _sentX, _sentY;
    BOOL _sentDrawn, _sent;
}

/* Reads the system pointer's image at one image pixel a point, as the
 * viewer draws cursor images, when its pixels changed. */
- (void)readImage {
    NSCursor *cursor = NSCursor.currentSystemCursor;
    NSImage *image = cursor.image;
    if (!image) return;
    NSSize size = image.size;
    CGFloat scale = MIN(1, MIN(maxCursorImage / MAX(size.width, 1), maxCursorImage / MAX(size.height, 1)));
    NSInteger w = MAX(1, lround(size.width * scale)), h = MAX(1, lround(size.height * scale));
    NSBitmapImageRep *rep = render(image, w, h);
    if (!rep) return;
    NSData *pixels = [NSData dataWithBytes:rep.bitmapData length:(NSUInteger)(rep.bytesPerRow * h)];
    NSPoint hot = cursor.hotSpot;
    int hx = (int)lround(hot.x * scale), hy = (int)lround(hot.y * scale);
    if ([pixels isEqualToData:_pixels] && hx == _hx && hy == _hy) return;
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    if (!png) return;
    _pixels = pixels;
    _hx = hx;
    _hy = hy;
    _image = [@"data:image/png;base64," stringByAppendingString:[png base64EncodedStringWithOptions:0]];
}

- (NSData *)messageOn:(CGRect)bounds drawn:(BOOL)drawn {
    [self readImage];
    double x = -1, y = -1;
    CGEventRef event = CGEventCreate(NULL);
    if (event) {
        CGPoint p = CGEventGetLocation(event);
        CFRelease(event);
        if (bounds.size.width > 0 && bounds.size.height > 0 && CGRectContainsPoint(bounds, p)) {
            x = round((p.x - bounds.origin.x) / bounds.size.width * 10000) / 10000;
            y = round((p.y - bounds.origin.y) / bounds.size.height * 10000) / 10000;
        }
    }
    if (!_image) return nil;
    BOOL newImage = !_sent || _image != _sentImage;
    if (!newImage && x == _sentX && y == _sentY && drawn == _sentDrawn) return nil;
    NSData *message = BDCursorMessage(drawn, newImage ? _image : nil, _hx, _hy, x, y);
    _sentImage = _image;
    _sentX = x;
    _sentY = y;
    _sentDrawn = drawn;
    _sent = YES;
    return message;
}

- (void)unsent {
    _sent = NO;
}
@end
