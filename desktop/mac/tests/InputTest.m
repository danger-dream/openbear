#import "../native/Control.h"
#import "../native/Wire.h"
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>

// Record constructed events inside this test only. No OS event posting or pasteboard access.
static CGEventRef events[64];
static int count;
static void record(CGEventTapLocation location, CGEventRef event) {
    assert(location == kCGHIDEventTap && count < 64);
    events[count++] = CGEventCreateCopy(event);
}
#define CGEventPost record
#import "../native/Control.m"
#undef CGEventPost
bool BDCurrent(uint64_t g) { return g == 1; }
void BDStatus(uint64_t g, NSDictionary *status) { abort(); }
void BDError(uint64_t g, NSString *message) { abort(); }

int main(void) {
    @autoreleasepool {
        NSDictionary *reply = clipboardReply(@{@"clipId":@23}, @"New");
        assert([reply[@"clipId"] isEqual:@23] && [reply[@"text"] isEqual:@"New"]);
        assert(clipboardReply(@{}, @"Legacy")[@"clipId"] == nil);
        BDInput *input = [BDInput new];
        input.bounds = CGRectMake(-1920, 12, 1920, 1080);
        void (^send)(NSDictionary *) = ^(NSDictionary *v) { [input apply:v generation:1]; };
        send(@{@"t":@"key", @"code":@"Foo", @"down":@YES});
        send(@{@"t":@"move", @"x":@-0.1, @"y":@0});
        assert(count == 0);
        send(@{@"t":@"key", @"code":@"MetaLeft", @"down":@YES});
        send(@{@"t":@"key", @"code":@"MetaLeft", @"down":@YES});
        send(@{@"t":@"key", @"code":@"KeyV", @"down":@YES});
        assert(count == 2 && CGEventGetType(events[0]) == kCGEventFlagsChanged);
        assert(CGEventGetFlags(events[1]) & kCGEventFlagMaskCommand);
        assert(CGEventGetIntegerValueField(events[1], kCGKeyboardEventKeycode) == kVK_ANSI_V);
        send(@{@"t":@"button", @"button":@0, @"x":@0, @"y":@0, @"down":@YES});
        send(@{@"t":@"move", @"x":@1, @"y":@1});
        assert(CGPointEqualToPoint(CGEventGetLocation(events[2]), CGPointMake(-1920, 12)));
        assert(CGPointEqualToPoint(CGEventGetLocation(events[3]), CGPointMake(-1, 1091)));
        assert(CGEventGetType(events[3]) == kCGEventLeftMouseDragged);
        [input releaseAll];
        [input releaseAll];
        assert(count == 7 && CGEventGetType(events[4]) == kCGEventLeftMouseUp);
        assert(CGEventGetType(events[5]) == kCGEventKeyUp && CGEventGetFlags(events[6]) == 0);
        send(@{@"t":@"wheel", @"x":@0.25, @"y":@0.5, @"dx":@0, @"dy":@120});
        assert(count == 8 && CGEventGetType(events[7]) == kCGEventScrollWheel);
        if (BDUnlocked() && !BDSecureInput()) {
            NSString *text = @"1234567890123456789🙂远程";
            send(@{@"t":@"text", @"text":text});
            assert(count == 12);
            NSMutableString *joined = [NSMutableString string];
            for (int i = 8; i < count; i += 2) {
                UniChar chars[32]; UniCharCount length = 0;
                CGEventKeyboardGetUnicodeString(events[i], 32, &length, chars);
                assert(length > 0 && !CFStringIsSurrogateHighCharacter(chars[length-1]));
                [joined appendString:[NSString stringWithCharacters:chars length:length]];
            }
            assert([joined isEqualToString:text]);
            puts("Unicode + surrogate boundary PASS");
        } else puts("Unicode skipped (locked or secure input)");
        for (int i = 0; i < count; i++) CFRelease(events[i]);
        puts("Offline events PASS: modifier, drag, display bounds, wheel, release; none posted");
    }
    return 0;
}
