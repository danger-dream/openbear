#import "../native/PermissionGuide.h"
#import "../native/Control.h"
#import <ApplicationServices/ApplicationServices.h>

static BOOL screen, control, unlocked = YES;
static int askedScreen, askedControl, screenRequests;
static NSURL *settings;
BOOL BDControlAvailable(void) { return control; }
BOOL BDUnlocked(void) { return unlocked; }
static BOOL askScreen(void) { askedScreen++; return NO; }
static Boolean askControl(CFDictionaryRef options) {
    assert(CFDictionaryGetValue(options, kAXTrustedCheckOptionPrompt) == kCFBooleanTrue);
    askedControl++;
    return false;
}

// No access to the real screen, system permission prompts or settings.
@interface TestWorkspace : NSObject
@end
@implementation TestWorkspace
+ (instancetype)sharedWorkspace { return [self new]; }
- (void)openApplicationAtURL:(NSURL *)url configuration:(NSWorkspaceOpenConfiguration *)config completionHandler:(id)handler {
    assert([url isEqual:NSBundle.mainBundle.bundleURL]);
    assert(config.createsNewApplicationInstance && !config.activates && !config.addsToRecentItems);
    assert([config.arguments isEqual:@[@"--request-screen"]] && !handler);
    screenRequests++;
}
- (void)activateFileViewerSelectingURLs:(NSArray *)urls { assert([urls isEqual:@[NSBundle.mainBundle.bundleURL]]); }
- (BOOL)openURL:(NSURL *)url { settings = url; return YES; }
@end

#define NSWorkspace TestWorkspace
#define CGPreflightScreenCaptureAccess() screenAllowed()
#define CGRequestScreenCaptureAccess askScreen
#define AXIsProcessTrusted BDControlAvailable
#define AXIsProcessTrustedWithOptions askControl
#define CGPreflightPostEventAccess BDControlAvailable
#define CGRequestPostEventAccess() abort()
static BOOL screenAllowed(void) { return screen; }
#import "../native/PermissionGuide.m"

@interface TestGuide : OBPermissionGuide
@end
@implementation TestGuide
- (void)loadWindow {
    [super loadWindow];
    [self.window setFrameOrigin:NSMakePoint(-9000, -9000)];
    self.window.alphaValue = 0;
}
@end

static void snapshot(NSWindow *window, NSString *name, NSString *appearance) {
    NSString *path = NSProcessInfo.processInfo.environment[@"OB_GUIDE_TEST_OUTPUT"];
    if (!path.length) return;
    NSView *view = window.contentView;
    window.appearance = [NSAppearance appearanceNamed:appearance];
    [view layoutSubtreeIfNeeded];
    NSBitmapImageRep *rep = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
    [view cacheDisplayInRect:view.bounds toBitmapImageRep:rep];
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    assert([png writeToFile:[path stringByAppendingPathComponent:name] atomically:YES]);
}

int main(void) {
    @autoreleasepool {
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSApp.applicationIconImage = [[NSImage alloc] initWithContentsOfFile:@"../native/OpenBear.icns"];
        TestGuide *guide = [TestGuide new];
        [guide refresh];
        assert(!guide.window);
        screen = control = YES;
        [guide present];
        assert(!guide.window);
        screen = control = unlocked = NO;
        [guide present];
        assert(!guide.window);
        unlocked = YES;
        [guide present];
        NSWindow *window = guide.window;
        [guide present];
        assert(window.isVisible && guide.window == window);
        NSButton *record = [guide valueForKey:@"screen"];
        NSButton *input = [guide valueForKey:@"control"];
        assert(!record.hidden && !input.hidden && !askedScreen && !askedControl);
        snapshot(window, @"missing.png", NSAppearanceNameAqua);
        [record performClick:nil];
        assert(screenRequests + askedScreen == 1 && !askedControl);
        [guide setValue:@0.01 forKey:@"fallbackAt"];
        [guide refresh];
        [guide refresh];
        snapshot(window, @"fallback.png", NSAppearanceNameAqua);
        assert(screenRequests + askedScreen == 1);
        // Removing an older copy from Settings must not strand the button in navigation-only mode.
        [record performClick:nil];
        assert(screenRequests + askedScreen == 2 && !askedControl);
        assert(screenRequests == 2 && [record.title isEqual:@"重新申请…"]);
        [guide openSettings:record];
        assert([settings.absoluteString isEqual:@"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"] && screenRequests == 2);
        snapshot(window, @"settings.png", NSAppearanceNameAqua);
        screen = YES;
        [guide refresh];
        assert(record.hidden && !input.hidden && window.isVisible);
        snapshot(window, @"view.png", NSAppearanceNameDarkAqua);
        [input performClick:nil];
        [input performClick:nil];
        assert(askedControl == 1 && [settings.absoluteString isEqual:@"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
        [[guide valueForKey:@"dismiss"] performClick:nil];
        [guide refresh];
        assert(!window.isVisible);
        [guide present];
        assert(window.isVisible && [input.title isEqual:@"开启…"]);
        unlocked = NO;
        [guide refresh];
        assert(!window.isVisible);
        unlocked = YES;
        control = YES;
        screen = NO;
        [guide present];
        assert(window.isVisible && !record.hidden && input.hidden);
        [record performClick:nil];
        [guide refresh];
        assert(screenRequests == 3 && askedControl == 1);
        snapshot(window, @"screen-only-missing.png", NSAppearanceNameDarkAqua);
        screen = YES;
        [guide refresh];
        assert(input.hidden && record.hidden);
        [guide setValue:@0.01 forKey:@"closeAt"];
        [guide refresh];
        assert(!window.isVisible && screenRequests == 3 && !askedScreen && askedControl == 1);
        puts("Mac permission guide PASS: idle, lock, explicit screen retry, fallback, view-only, reopen, ready");
    }
    return 0;
}
