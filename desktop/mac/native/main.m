#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
#import <ApplicationServices/ApplicationServices.h>
#import <QuartzCore/QuartzCore.h>
#include <stdio.h>
#import "Capture.h"
#import "Control.h"
#import "PermissionGuide.h"
#import "Pointer.h"
#import "Resolution.h"
#import "Wire.h"
#include <signal.h>
#include <math.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static NSString *const screenError = @"无法录屏。请在 Mac 的“系统设置 → 隐私与安全性 → 屏幕与系统音频录制”中允许 OpenBear Desktop，再重新连接。";
static NSString *const controlError = @"当前仅可查看。请在 Mac 的“系统设置 → 隐私与安全性 → 辅助功能”中允许 OpenBear Desktop，再开启控制。";

static int consent(BOOL request, BOOL asJSON) {
    if (request) {
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyAccessory];
        OBRequestAccess(YES);
        OBRequestAccess(NO);
    }
    BOOL screen = CGPreflightScreenCaptureAccess(), control = BDControlAvailable(), unlocked = BDUnlocked();
    if (asJSON) {
        printf("{\"screen\":%s,\"control\":%s,\"unlocked\":%s}\n",
               screen ? "true" : "false",
               control ? "true" : "false",
               unlocked ? "true" : "false");
        fflush(stdout);
        return !screen ? 1 : control ? 0 : 2;
    }
    fprintf(stderr, "OpenBearDesktop: screen=%s control=%s unlocked=%s\n", screen ? "yes" : "no",
            control ? "yes" : "no", unlocked ? "yes" : "no");
    if (!screen) fprintf(stderr, "%s\n", screenError.UTF8String);
    if (!control) fprintf(stderr, "%s\n", controlError.UTF8String);
    return !screen ? 1 : control ? 0 : 2;
}

static BOOL integerInRange(id value, double min, double max) {
    if (![value isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) return NO;
    double x = [value doubleValue];
    return isfinite(x) && min <= x && x <= max && floor(x) == x;
}

static BOOL validConfig(NSDictionary *config) {
    for (NSString *field in @[@"control", @"audio"]) {
        id value = config[field];
        if (!value || CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID()) return NO;
    }
    return integerInRange(config[@"monitor"], 0, 255) && integerInRange(config[@"fps"], 1, 120) &&
           integerInRange(config[@"kbps"], 1, 200000) && integerInRange(config[@"height"], 2, 2160);
}

@interface OBApp : NSObject <NSApplicationDelegate>
@property(nonatomic, copy) NSString *agentSocket;
- (void)stopSharing:(id)sender;
@end

@implementation OBApp {
    BDCapture *_capture;
    BDInput *_input;
    NSDictionary *_config, *_display;
    uint64_t _generation;
    BOOL _control, _ending, _inSession, _paused;
    OBPermissionGuide *_guide;
    NSPanel *_card;
    NSTextField *_stats;
    NSArray<NSString *> *_lines;
    EventHotKeyRef _stopKey;
    EventHandlerRef _stopHandler;
    NSTimer *_timer, *_pointerTimer, *_restoreTimer;
    BDPointer *_pointer;
    BDResolution *_resolution;
    NSTimeInterval _lastHealthAt, _retrySince;
    NSUInteger _captureRetries;
    dispatch_source_t _term, _interrupt, _hangup, _guideRequest;
}

static OSStatus stopPressed(EventHandlerCallRef next, EventRef event, void *data) {
    (void)next;
    EventHotKeyID key;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof key, NULL, &key) != noErr ||
        key.signature != 'OBnd') return eventNotHandledErr;
    [(__bridge OBApp *)data stopSharing:nil];
    return noErr;
}

- (void)showMetrics {
    if (!_display || _lines.count != 5) return;
    NSScreen *active = nil;
    for (NSScreen *s in NSScreen.screens) {
        if ([s.deviceDescription[@"NSScreenNumber"] unsignedIntValue] == _capture.displayID) { active = s; break; }
    }
    if (!active) return;
    if (!_card) {
        _card = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 101, 119)
                  styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                  backing:NSBackingStoreBuffered defer:NO];
        _card.opaque = NO;
        _card.backgroundColor = NSColor.clearColor;
        _card.hasShadow = NO;
        _card.hidesOnDeactivate = NO;
        _card.ignoresMouseEvents = YES;
        _card.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
        _card.level = NSStatusWindowLevel;
        _card.contentView.wantsLayer = YES;
        _card.contentView.layer.backgroundColor = [NSColor colorWithSRGBRed:0.055 green:0.067 blue:0.106 alpha:0.66].CGColor;
        _card.contentView.layer.cornerRadius = 5;
        _stats = [NSTextField labelWithString:@""];
        _stats.frame = NSMakeRect(8, 7, 87, 104);
        _stats.maximumNumberOfLines = 6;
        [_card.contentView addSubview:_stats];
        EventTypeSpec key = { kEventClassKeyboard, kEventHotKeyPressed };
        if (InstallApplicationEventHandler(stopPressed, 1, &key, (__bridge void *)self, &_stopHandler) == noErr) {
            EventHotKeyID ident = { 'OBnd', 1 };
            RegisterEventHotKey(kVK_Escape, controlKey | optionKey | shiftKey, ident, GetApplicationEventTarget(), 0, &_stopKey);
        }
    }
    NSString *size = [NSString stringWithFormat:@"%@×%@", _display[@"width"], _display[@"height"]];
    NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
    style.minimumLineHeight = style.maximumLineHeight = 17;
    style.lineBreakMode = NSLineBreakByClipping;
    NSString *text = [[_lines arrayByAddingObject:size] componentsJoinedByString:@"\n"];
    _stats.attributedStringValue = [[NSAttributedString alloc] initWithString:text attributes:@{
        NSFontAttributeName:[NSFont monospacedSystemFontOfSize:12 weight:NSFontWeightRegular],
        NSForegroundColorAttributeName:NSColor.whiteColor, NSParagraphStyleAttributeName:style}];
    NSRect frame = active.visibleFrame;
    [_card setFrameOrigin:NSMakePoint(NSMaxX(frame) - 115, NSMinY(frame) + 14)];
    [_card orderFrontRegardless];
}

- (void)hideMetrics {
    if (_stopKey) { UnregisterEventHotKey(_stopKey); _stopKey = NULL; }
    if (_stopHandler) { RemoveEventHandler(_stopHandler); _stopHandler = NULL; }
    [_card orderOut:nil];
    _card = nil;
    _stats = nil;
    _lines = nil;
}

- (void)writeAgentHealth {
    if (!self.agentSocket.length) return;
    BOOL screen = CGPreflightScreenCaptureAccess();
    BOOL control = BDControlAvailable();
    BOOL unlocked = BDUnlocked();
    long long now = (long long)[[NSDate date] timeIntervalSince1970];
    NSString *json = [NSString stringWithFormat:@"{\"screen\":%s,\"control\":%s,\"unlocked\":%s,\"guide\":%s,\"pid\":%d,\"at\":%lld}\n",
                      screen ? "true" : "false",
                      control ? "true" : "false",
                      unlocked ? "true" : "false",
                      _guide.window.isVisible ? "true" : "false",
                      (int)getpid(),
                      now];
    NSString *tmp = [NSString stringWithFormat:@"/var/tmp/openbear-node-display.%d.json", (int)getuid()];
    [json writeToFile:tmp atomically:YES encoding:NSUTF8StringEncoding error:nil];
    _lastHealthAt = NSProcessInfo.processInfo.systemUptime;
}

- (void)resetSession {
    BDAdvance();
    [_pointer unsent];
    _control = NO;
    _inSession = NO;
    _captureRetries = 0;
    _paused = NO;
    [self hideMetrics];
    [_input releaseAll];
    [_capture close];
    _capture = nil;
    if (!_restoreTimer) [_resolution restore];
    _config = nil;
    _display = nil;
}

- (void)cancelRestore {
    [_restoreTimer invalidate];
    _restoreTimer = nil;
}

- (void)finish:(NSString *)message notify:(BOOL)notify {
    [self cancelRestore];
    if (self.agentSocket.length) {
        [self resetSession];
        BDFinish(notify, message);
        return;
    }
    if (_ending) return;
    _ending = YES;
    [self resetSession];
    [_timer invalidate];
    [_pointerTimer invalidate];
    BDFinish(notify, message);
}

- (void)stopSharing:(id)sender { [self finish:nil notify:YES]; }

- (void)quitApp:(id)sender {
    [self cancelRestore];
    [self resetSession];
    [_timer invalidate];
    _exit(0);
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    [self quitApp:nil];
    return NSTerminateLater;
}

- (dispatch_source_t)observeSignal:(int)signum {
    signal(signum, SIG_IGN);
    dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, signum, 0, dispatch_get_main_queue());
    __weak OBApp *weakSelf = self;
    dispatch_source_set_event_handler(source, ^{
        OBApp *app = weakSelf;
        if (!app) return;
        if (signum != SIGUSR1) { [app quitApp:nil]; return; }
        if (app->_config || app->_ending) return;
        if (!app->_guide) app->_guide = [OBPermissionGuide new];
        [app->_guide present];
        [app writeAgentHealth];
    });
    dispatch_resume(source);
    return source;
}

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    _input = [[BDInput alloc] init];
    __weak OBApp *weakSelf = self;
    if (self.agentSocket.length) {
        _guideRequest = [self observeSignal:SIGUSR1];
        [self writeAgentHealth];
        BDOpenWireAgent(self.agentSocket,
            ^{
                OBApp *s = weakSelf;
                if (!s) return;
                s->_inSession = YES;
            },
            ^(NSDictionary *event) { [weakSelf receive:event]; },
            ^{ [weakSelf resetSession]; });
    } else {
        BDOpenWire(^(NSDictionary *event) { [weakSelf receive:event]; },
                   ^{ [weakSelf finish:nil notify:NO]; });
    }
    _term = [self observeSignal:SIGTERM];
    _interrupt = [self observeSignal:SIGINT];
    _hangup = [self observeSignal:SIGHUP];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(screensChanged:)
                                               name:NSApplicationDidChangeScreenParametersNotification object:nil];
    _timer = [NSTimer timerWithTimeInterval:0.8 repeats:YES block:^(NSTimer * __unused timer) { [weakSelf safetyCheck]; }];
    [NSRunLoop.mainRunLoop addTimer:_timer forMode:NSRunLoopCommonModes];
    _pointer = [BDPointer new];
    _resolution = [BDResolution new];
    _pointerTimer = [NSTimer timerWithTimeInterval:0.033 repeats:YES block:^(NSTimer * __unused timer) { [weakSelf sendPointer]; }];
    [NSRunLoop.mainRunLoop addTimer:_pointerTimer forMode:NSRunLoopCommonModes];
}

/* The video shows the pointer only to a viewer watching; one in control
 * draws its own from these messages. */
- (void)sendPointer {
    if (_ending || !_display || !_config) return;
    NSData *message = [_pointer messageOn:_input.bounds drawn:!_control];
    if (message && !BDSend(_generation, 3, message)) [_pointer unsent];
}

- (void)publishDisplay {
    if (!_display || _ending) return;
    BOOL capable = BDControlAvailable();
    NSMutableDictionary *status = [_display mutableCopy];
    status[@"control"] = @(capable);
    status[@"viewport"] = @YES;
    status[@"locked"] = @(!BDUnlocked());
    [self showMetrics];
    BDStatus(_generation, status);
}

- (void)safetyCheck {
    if (_ending) return;
    if (self.agentSocket.length && NSProcessInfo.processInfo.systemUptime - _lastHealthAt >= 2.0) {
        [self writeAgentHealth];
    }
    [_guide refresh];
    if (!_config) return;
    if (!CGPreflightScreenCaptureAccess()) {
        [self finish:screenError notify:YES];
        return;
    }
    if (_control && !BDControlAvailable()) {
        _control = NO;
        [_capture showCursor:YES];
        [_resolution restore];
        [_input releaseAll];
        [self publishDisplay];
        BDError(_generation, controlError);
    }
}

- (void)configure:(NSDictionary *)config keeping:(CGDirectDisplayID)previous {
    if (!validConfig(config)) { [self finish:@"共享参数无效。请检查显示器、分辨率、帧率和码率。" notify:YES]; return; }
    if (!CGPreflightScreenCaptureAccess()) { [self finish:screenError notify:YES]; return; }

    BOOL follow = [config[@"control"] boolValue] && BDControlAvailable() &&
        integerInRange(config[@"viewportWidth"], 400, 3840) && integerInRange(config[@"viewportHeight"], 400, 2160);
    int width = follow ? [config[@"viewportWidth"] intValue] : 0;
    int height = follow ? [config[@"viewportHeight"] intValue] : 0;
    [self cancelRestore];
    if (_paused) {
        _config = [config copy];
        if (!follow) [_resolution restore];
        return;
    }
    if (_capture && _config && _display && !previous &&
        [_config[@"viewportWidth"] intValue] == width && [_config[@"viewportHeight"] intValue] == height &&
        [_config[@"monitor"] isEqual:config[@"monitor"]] &&
        [_config[@"fps"] isEqual:config[@"fps"]] &&
        [_config[@"height"] isEqual:config[@"height"]] &&
        [_config[@"audio"] isEqual:config[@"audio"]]) {
        BOOL newCtrl = [config[@"control"] boolValue] && BDControlAvailable();
        if (_control && !newCtrl) [_input releaseAll];
        _control = newCtrl;
        [_capture showCursor:!_control];
        int newKbps = [config[@"kbps"] intValue];
        if (newKbps != [_config[@"kbps"] intValue]) {
            [_capture updateBitrate:newKbps];
        }
        _config = [config copy];
        [self publishDisplay];
        return;
    }

    _generation = BDAdvance();
    [_pointer unsent];
    _control = NO;
    [_input releaseAll];
    [_capture close];
    _display = nil;
    _config = [config copy];
    NSMutableDictionary *media = [_config mutableCopy];
    media[@"control"] = @([_config[@"control"] boolValue] && BDControlAvailable());
    _capture = [[BDCapture alloc] initWithConfig:media generation:_generation];
    __weak OBApp *weakSelf = self;
    _capture.adjustDisplay = ^BOOL(CGDirectDisplayID display) {
        OBApp *app = weakSelf;
        if (!app || app->_ending) return NO;
        if (!follow || !BDControlAvailable()) return [app->_resolution restore];
        return [app->_resolution resize:display width:width height:height];
    };
    uint64_t generation = _generation;
    _capture.onFailure = ^(NSString *message) {
        OBApp *app = weakSelf;
        if (!app || app->_ending || !BDCurrent(generation)) return;
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        if (!app->_captureRetries || now - app->_retrySince > 10) {
            app->_retrySince = now;
            app->_captureRetries = 0;
        }
        if (!app->_config || ++app->_captureRetries > 3) {
            [app finish:message notify:YES];
            return;
        }
        // Retire before retrying: an unchanged config must not reuse the failed stream.
        uint64_t retry = app->_generation = BDAdvance();
        app->_control = NO;
        [app->_input releaseAll];
        [app->_capture close];
        app->_capture = nil;
        app->_display = nil;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 450 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            if (!app->_ending && !app->_paused && app->_config && BDCurrent(retry)) {
                [app configure:app->_config keeping:0];
            }
        });
    };
    _capture.onDisplay = ^(NSDictionary *status, CGRect bounds) {
        OBApp *app = weakSelf;
        if (!app || app->_ending || !BDCurrent(generation)) return;
        if (!app->_display) {
            app->_input.bounds = bounds;
            BOOL requested = [app->_config[@"control"] boolValue];
            app->_control = requested && BDControlAvailable();
            if (requested && !app->_control) BDError(app->_generation, controlError);
        }
        app->_display = status;
        [app publishDisplay];
    };
    [_capture startKeepingDisplay:previous];
}

- (void)screensChanged:(NSNotification *)note {
    if (!_ending && _config && _capture.displayID) [self configure:_config keeping:_capture.displayID];
}

- (void)receive:(NSDictionary *)event {
    if (_ending) return;
    NSString *type = event[@"t"];
    if ([type isEqual:@"metrics"] || [type isEqual:@"config"]) {
        NSArray *values = event[@"metrics"];
        if (![values isKindOfClass:NSArray.class] || values.count != 5) return;
        for (id line in values) if (![line isKindOfClass:NSString.class] || [line length] > 32) return;
        _lines = [values copy];
        if ([type isEqual:@"metrics"]) { [self showMetrics]; return; }
    }
    if ([type isEqual:@"disconnect"]) {
        if (self.agentSocket.length && _config && !_restoreTimer) {
            __weak OBApp *weakSelf = self;
            _restoreTimer = [NSTimer scheduledTimerWithTimeInterval:6 repeats:NO block:^(NSTimer *timer) {
                OBApp *app = weakSelf;
                if (!app || timer != app->_restoreTimer) return;
                app->_restoreTimer = nil;
                [app->_resolution restore];
            }];
        }
        _generation = BDAdvance();
        BDStatus(_generation, @{@"t":@"disconnectAck"});
        return;
    }
    if ([type isEqual:@"pause"]) {
        id flag = event[@"paused"];
        if (!flag || CFGetTypeID((__bridge CFTypeRef)flag) != CFBooleanGetTypeID() || _paused == [flag boolValue]) return;
        _paused = [flag boolValue];
        if (_paused) {
            _generation = BDAdvance();
            [_input releaseAll];
            [_capture close];
            _capture = nil;
            _display = nil;
            [self hideMetrics];
        } else if (_config) {
            [self configure:_config keeping:0];
        }
        return;
    }
    if ([type isEqual:@"config"]) { [self configure:event keeping:0]; return; }
    if ([type isEqual:@"release"]) { [_input releaseAll]; return; }
    if (!_display) return;
    if ([type isEqual:@"idr"]) { [_capture requestKeyframe]; return; }
    if (!_control) return;
    if (!BDControlAvailable()) { [self safetyCheck]; return; }
    [_input apply:event generation:_generation];
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc == 2 && !strcmp(argv[1], "--check")) return consent(NO, NO);
        if (argc == 2 && !strcmp(argv[1], "--check-json")) return consent(NO, YES);
        if (argc == 2 && !strcmp(argv[1], "--request")) return consent(YES, NO);
        if (argc == 2 && !strcmp(argv[1], "--request-screen")) {
            [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyAccessory];
            if (BDUnlocked()) OBRequestAccess(YES);
            return 0;
        }
        NSString *agentSock = nil;
        if (argc == 3 && !strcmp(argv[1], "--agent")) {
            agentSock = [NSString stringWithUTF8String:argv[2]];
        } else if (argc != 1) {
            fprintf(stderr, "usage: OpenBearDesktop [--check | --check-json | --request | --request-screen | --agent SOCKET]\n");
            return 64;
        }
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        static OBApp *delegate;
        delegate = [[OBApp alloc] init];
        delegate.agentSocket = agentSock;
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
