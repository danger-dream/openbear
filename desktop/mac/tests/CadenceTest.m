// Feed the production callback synthetic NV12 surfaces. No capture permission needed.
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
static int submissions, forced, simulate, skipped;
static int failAt = -1;
static BOOL retryAfterSkip, retryAfterRequest;
static OSStatus submit(VTCompressionSessionRef enc, CVImageBufferRef image, CMTime pts, CMTime duration,
                       CFDictionaryRef props, VTEncodeInfoFlags *info, VTCompressionOutputHandler callback) {
    int i = submissions++;
    if (props) ++forced;
    if (i == 13) retryAfterSkip = props != NULL;
    if (i == 37) retryAfterRequest = props != NULL;
    if (simulate && (i == 12 || i == 36)) {
        ++skipped;
        callback(noErr, kVTEncodeInfo_FrameDropped, NULL);
        return noErr;
    }
    return VTCompressionSessionEncodeFrameWithOutputHandler(enc, image, pts, duration, props, info, callback);
}
#define main mediaMain
#define BD_TEST_VIDEO_SINK collect
static bool collect(uint64_t generation, uint8_t kind, NSData *payload);
#define VTCompressionSessionEncodeFrameWithOutputHandler submit
#import "MediaTest.m"
#undef VTCompressionSessionEncodeFrameWithOutputHandler
#undef main
#undef BD_TEST_VIDEO_SINK

static int pictures, intra;
static NSMutableData *stream;
static NSMutableArray *timeline;
static double started;
static bool collect(uint64_t generation, uint8_t kind, NSData *payload) {
    CHECK(generation == 1 && kind == 1, "unexpected stream");
    if (pictures == failAt) { failAt = -1; return false; }
    if (inspectAU(payload, pictures ? 1 : 0)) ++intra;
    [timeline addObject:@[@(nowMS()-started), @(payload.length)]];
    [stream appendData:payload];
    ++pictures;
    return true;
}

@interface BDCapture (Synthetic)
- (void)measure:(int)count;
@end
@implementation BDCapture (Synthetic)
- (void)measure:(int)count {
    _width = W; _height = H; _kbps = KBPS;
    _encoder = createEncoder(W, H, _fps, KBPS);
    CHECK(_encoder, "hardware encoder unavailable");
    double begin = started = nowMS();
    timeline = [NSMutableArray array];
    for (int i = 0; i < count; i++) {
        @autoreleasepool {
            if (_lastFrame) CVPixelBufferRelease(_lastFrame);
            _lastFrame = pattern(i % FRAMES);
            if (!simulate) {
                OK(CVPixelBufferLockBaseAddress(_lastFrame, 0));
                uint8_t *y = CVPixelBufferGetBaseAddressOfPlane(_lastFrame, 0);
                size_t stride = CVPixelBufferGetBytesPerRowOfPlane(_lastFrame, 0);
                for (int row = 0; row < 400; row += 16) {
                    for (int x = 0; x < W-12; x += 13) {
                        int h = 3 + ((row * 31 ^ x * 79) % 11);
                        for (int dy = 0; dy < h; dy++) memset(y+(row+dy)*stride+x, dy%4 ? 28 : 230, 9);
                    }
                }
                OK(CVPixelBufferUnlockBaseAddress(_lastFrame, 0));
            }
            double wait = begin + 1000.0*i/_fps - nowMS();
            if (wait > 0) [NSThread sleepForTimeInterval:wait/1000.0];
            if (simulate && i == 36) atomic_store(&_forceIDR, true);
            [self encodeCurrentFrame];
        }
    }
    OK(VTCompressionSessionCompleteFrames(_encoder, kCMTimeInvalid));
    printf("input=%d seconds=%.3f forced=%d delivered=%d idr=%d simulatedSkips=%d bytes=%zu\n",
           submissions, (nowMS()-begin)/1000, forced, pictures, intra, skipped, (size_t)stream.length);
    CHECK([stream writeToFile:@"cadence.h264" atomically:YES], "sample write failed");
    if (simulate) {
        CHECK(skipped == 2 && failAt == -1, "missing injected failures");
        CHECK(!retryAfterSkip && retryAfterRequest && forced >= 4, "incorrect retry after skip=%d explicit=%d total=%d", retryAfterSkip, retryAfterRequest, forced);
    }
    NSData *times = [NSJSONSerialization dataWithJSONObject:timeline options:0 error:NULL];
    CHECK([times writeToFile:@"cadence.json" atomically:YES], "timeline write failed");
    if (!simulate) {
        int before = intra;
        [self updateBitrate:16000];
        dispatch_sync(_samples, ^{});
        OK(VTCompressionSessionCompleteFrames(_encoder, kCMTimeInvalid));
        CHECK(intra == before + 1, "bitrate change did not refresh the idle desktop");
        CFTypeRef value = NULL;
        OK(VTSessionCopyProperty(_encoder, kVTCompressionPropertyKey_AverageBitRate, NULL, &value));
        CHECK([(__bridge NSNumber *)value intValue] == 16000000, "wrong new bitrate");
        CFRelease(value);
    }
    VTCompressionSessionInvalidate(_encoder);
    CFRelease(_encoder); _encoder = NULL;
    CVPixelBufferRelease(_lastFrame); _lastFrame = NULL;
}
@end

int main(int argc, const char **argv) {
    @autoreleasepool {
        simulate = argc > 1 && !strcmp(argv[1], "drop");
        if (simulate) failAt = 23;
        stream = [NSMutableData data];
        BDCapture *capture = [[BDCapture alloc] initWithConfig:@{@"fps":@60} generation:1];
        [capture measure:simulate ? 60 : 240];
    }
    return 0;
}
