#import <Cocoa/Cocoa.h>
#import "../native/Wire.h"
#import <assert.h>
#import "../native/Control.h"
#import "../native/Capture.h"
#import <ApplicationServices/ApplicationServices.h>

static NSUInteger starts, closes;
@interface TestCapture : BDCapture
@end
@implementation TestCapture
- (void)startKeepingDisplay:(CGDirectDisplayID)previous {
    (void)previous;
    starts++;
    self.onDisplay(@{@"t":@"display", @"width":@1280, @"height":@720}, CGRectMake(0, 0, 1280, 720));
}
- (void)close { closes++; }
- (void)showCursor:(BOOL)show { (void)show; }
@end

#define BDCapture TestCapture
#define CGPreflightScreenCaptureAccess() YES
#define BDControlAvailable() NO
#define BDUnlocked() YES

static BOOL acknowledged;
static void recordStatus(uint64_t generation, NSDictionary *message) {
    acknowledged = generation && [message[@"t"] isEqual:@"disconnectAck"];
}
#define main desktopMain
#define BDStatus recordStatus
#import "../native/main.m"
#undef main

@interface TestResolution : NSObject
@property(nonatomic) NSUInteger restores;
@end
@implementation TestResolution
- (BOOL)restore { self.restores++; return YES; }
@end

int main(void) {
    @autoreleasepool {
        OBApp *app = [OBApp new];
        app.agentSocket = @"test";
        TestResolution *screen = [TestResolution new];
        [app setValue:screen forKey:@"resolution"];
        [app receive:@{@"t":@"pause", @"paused":@1}];
        [app receive:@{@"t":@"pause", @"paused":@YES}];
        assert([[app valueForKey:@"paused"] boolValue] && screen.restores == 0);
        [app receive:@{@"t":@"pause", @"paused":@NO}];
        assert(![[app valueForKey:@"paused"] boolValue]);
        [app setValue:@{} forKey:@"config"];
        [app receive:@{@"t":@"disconnect"}];
        [app resetSession];
        NSTimer *timer = [app valueForKey:@"restoreTimer"];
        assert(acknowledged && timer.valid && screen.restores == 0);
        [timer fire];
        assert(screen.restores == 1);
        [app resetSession];
        assert(screen.restores == 2);
        NSDictionary *cfg = @{@"control":@NO, @"audio":@NO, @"fps":@30, @"kbps":@4500, @"height":@720, @"monitor":@0};
        [app configure:cfg keeping:0];
        TestCapture *failed = [app valueForKey:@"capture"];
        failed.onFailure(@"stopped");
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.7]];
        assert(starts == 2 && closes == 1 && failed != [app valueForKey:@"capture"]);
        failed.onFailure(@"late error");
        TestCapture *current = [app valueForKey:@"capture"];
        current.onFailure(@"stopped");
        [app receive:@{@"t":@"pause", @"paused":@YES}];
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.7]];
        assert(starts == 2 && closes == 2 && ![app valueForKey:@"capture"]);
        printf("PASS: failed capture replaced once, stale callback and paused retry ignored\n");
        printf("PASS: suspended capture, delayed and explicit restore\n");
    }
    return 0;
}
