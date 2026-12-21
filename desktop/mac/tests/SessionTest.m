#import <Cocoa/Cocoa.h>
#import "../native/Wire.h"
#import <assert.h>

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
        printf("PASS: suspended capture, delayed and explicit restore\n");
    }
    return 0;
}
