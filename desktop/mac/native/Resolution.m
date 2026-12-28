#import "Resolution.h"
#include <math.h>

/* App-only transactions revert when the process dies. The agent itself may
 * serve many sessions, so restore the saved mode explicitly between them. */
static BOOL setMode(CGDirectDisplayID display, CGDisplayModeRef mode) {
    CGDisplayConfigRef config = NULL;
    if (CGBeginDisplayConfiguration(&config) != kCGErrorSuccess) return NO;
    if (CGConfigureDisplayWithDisplayMode(config, display, mode, NULL) != kCGErrorSuccess) {
        CGCancelDisplayConfiguration(config);
        return NO;
    }
    return CGCompleteDisplayConfiguration(config, kCGConfigureForAppOnly) == kCGErrorSuccess;
}

static double distanceTo(CGDisplayModeRef mode, int width, int height) {
    double w = CGDisplayModeGetWidth(mode), h = CGDisplayModeGetHeight(mode);
    if (w < 400 || h < 400) return INFINITY;
    double x = log(w / width), y = log(h / height);
    return x * x + y * y + 1.5 * (x - y) * (x - y);
}

@implementation BDResolution {
    CGDirectDisplayID _display;
    CGDisplayModeRef _original;
}

- (BOOL)restore {
    if (!_original || !setMode(_display, _original)) return NO;
    CGDisplayModeRelease(_original);
    _original = NULL;
    _display = 0;
    return YES;
}

- (BOOL)resize:(CGDirectDisplayID)display width:(int)width height:(int)height {
    if (width < 400 || width > 3840 || height < 400 || height > 2160) return [self restore];
    BOOL restored = _original && _display != display && [self restore];
    if ((_original && _display != display) || CGDisplayIsInMirrorSet(display)) return restored;
    CGDisplayModeRef current = CGDisplayCopyDisplayMode(display);
    if (!current) return restored;
    CGDisplayModeRef best = current;
    double score = distanceTo(current, width, height);
    NSArray *modes = CFBridgingRelease(CGDisplayCopyAllDisplayModes(display, NULL));
    for (id value in modes) {
        CGDisplayModeRef mode = (__bridge CGDisplayModeRef)value;
        if (!CGDisplayModeIsUsableForDesktopGUI(mode)) continue;
        double cost = distanceTo(mode, width, height);
        if (CGDisplayModeGetRefreshRate(mode) != CGDisplayModeGetRefreshRate(current)) cost += 0.001;
        if (cost < score) { best = mode; score = cost; }
    }
    BOOL changed = best != current && setMode(display, best);
    if (changed && !_original) {
        _original = CGDisplayModeRetain(current);
        _display = display;
    }
    CGDisplayModeRelease(current);
    return restored || changed;
}

- (void)dealloc {
    if (_original) CGDisplayModeRelease(_original);
}
@end
