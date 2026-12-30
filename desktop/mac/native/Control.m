#import "Control.h"
#import "Wire.h"
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include <math.h>

static void wakeDisplayIfNeeded(void) {
    static NSTimeInterval lastWake = 0;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (now - lastWake < 1.5) return;
    lastWake = now;
    IOPMAssertionID aid = 0;
    if (IOPMAssertionDeclareUserActivity(CFSTR("BearDesk remote input"), kIOPMUserActiveLocal, &aid) == kIOReturnSuccess && aid) {
        IOPMAssertionRelease(aid);
    }
}

BOOL BDUnlocked(void) {
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    return [session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue] &&
           [session[(__bridge NSString *)kCGSessionLoginDoneKey] boolValue] &&
           ![session[@"CGSSessionScreenIsLocked"] boolValue];
}

BOOL BDControlAvailable(void) {
    return AXIsProcessTrusted() && CGPreflightPostEventAccess();
}

BOOL BDSecureInput(void) { return IsSecureEventInputEnabled(); }

// KeyboardEvent.code names physical positions, not layout-dependent characters.
static NSDictionary<NSString *, NSNumber *> *keyMap(void) {
    static NSDictionary *keys;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        keys = @{
            @"KeyA":@(kVK_ANSI_A), @"KeyB":@(kVK_ANSI_B), @"KeyC":@(kVK_ANSI_C), @"KeyD":@(kVK_ANSI_D),
            @"KeyE":@(kVK_ANSI_E), @"KeyF":@(kVK_ANSI_F), @"KeyG":@(kVK_ANSI_G), @"KeyH":@(kVK_ANSI_H),
            @"KeyI":@(kVK_ANSI_I), @"KeyJ":@(kVK_ANSI_J), @"KeyK":@(kVK_ANSI_K), @"KeyL":@(kVK_ANSI_L),
            @"KeyM":@(kVK_ANSI_M), @"KeyN":@(kVK_ANSI_N), @"KeyO":@(kVK_ANSI_O), @"KeyP":@(kVK_ANSI_P),
            @"KeyQ":@(kVK_ANSI_Q), @"KeyR":@(kVK_ANSI_R), @"KeyS":@(kVK_ANSI_S), @"KeyT":@(kVK_ANSI_T),
            @"KeyU":@(kVK_ANSI_U), @"KeyV":@(kVK_ANSI_V), @"KeyW":@(kVK_ANSI_W), @"KeyX":@(kVK_ANSI_X),
            @"KeyY":@(kVK_ANSI_Y), @"KeyZ":@(kVK_ANSI_Z),
            @"Digit0":@(kVK_ANSI_0), @"Digit1":@(kVK_ANSI_1), @"Digit2":@(kVK_ANSI_2), @"Digit3":@(kVK_ANSI_3),
            @"Digit4":@(kVK_ANSI_4), @"Digit5":@(kVK_ANSI_5), @"Digit6":@(kVK_ANSI_6), @"Digit7":@(kVK_ANSI_7),
            @"Digit8":@(kVK_ANSI_8), @"Digit9":@(kVK_ANSI_9),
            @"Backquote":@(kVK_ANSI_Grave), @"Minus":@(kVK_ANSI_Minus), @"Equal":@(kVK_ANSI_Equal),
            @"BracketLeft":@(kVK_ANSI_LeftBracket), @"BracketRight":@(kVK_ANSI_RightBracket),
            @"Backslash":@(kVK_ANSI_Backslash), @"IntlBackslash":@(kVK_ISO_Section),
            @"Semicolon":@(kVK_ANSI_Semicolon), @"Quote":@(kVK_ANSI_Quote), @"Comma":@(kVK_ANSI_Comma),
            @"Period":@(kVK_ANSI_Period), @"Slash":@(kVK_ANSI_Slash), @"Enter":@(kVK_Return),
            @"Tab":@(kVK_Tab), @"Space":@(kVK_Space), @"Backspace":@(kVK_Delete), @"Delete":@(kVK_ForwardDelete),
            @"Escape":@(kVK_Escape), @"CapsLock":@(kVK_CapsLock), @"Insert":@(kVK_Help),
            @"ShiftLeft":@(kVK_Shift), @"ShiftRight":@(kVK_RightShift), @"ControlLeft":@(kVK_Control),
            @"ControlRight":@(kVK_RightControl), @"AltLeft":@(kVK_Option), @"AltRight":@(kVK_RightOption),
            @"MetaLeft":@(kVK_Command), @"MetaRight":@(kVK_RightCommand), @"Fn":@(kVK_Function),
            @"ArrowLeft":@(kVK_LeftArrow), @"ArrowRight":@(kVK_RightArrow),
            @"ArrowUp":@(kVK_UpArrow), @"ArrowDown":@(kVK_DownArrow),
            @"Home":@(kVK_Home), @"End":@(kVK_End), @"PageUp":@(kVK_PageUp), @"PageDown":@(kVK_PageDown),
            @"F1":@(kVK_F1), @"F2":@(kVK_F2), @"F3":@(kVK_F3), @"F4":@(kVK_F4), @"F5":@(kVK_F5),
            @"F6":@(kVK_F6), @"F7":@(kVK_F7), @"F8":@(kVK_F8), @"F9":@(kVK_F9), @"F10":@(kVK_F10),
            @"F11":@(kVK_F11), @"F12":@(kVK_F12), @"F13":@(kVK_F13), @"F14":@(kVK_F14), @"F15":@(kVK_F15),
            @"F16":@(kVK_F16), @"F17":@(kVK_F17), @"F18":@(kVK_F18), @"F19":@(kVK_F19), @"F20":@(kVK_F20),
            @"Numpad0":@(kVK_ANSI_Keypad0), @"Numpad1":@(kVK_ANSI_Keypad1), @"Numpad2":@(kVK_ANSI_Keypad2),
            @"Numpad3":@(kVK_ANSI_Keypad3), @"Numpad4":@(kVK_ANSI_Keypad4), @"Numpad5":@(kVK_ANSI_Keypad5),
            @"Numpad6":@(kVK_ANSI_Keypad6), @"Numpad7":@(kVK_ANSI_Keypad7), @"Numpad8":@(kVK_ANSI_Keypad8),
            @"Numpad9":@(kVK_ANSI_Keypad9), @"NumLock":@(kVK_ANSI_KeypadClear), @"NumpadEnter":@(kVK_ANSI_KeypadEnter),
            @"NumpadDecimal":@(kVK_ANSI_KeypadDecimal), @"NumpadAdd":@(kVK_ANSI_KeypadPlus),
            @"NumpadSubtract":@(kVK_ANSI_KeypadMinus), @"NumpadMultiply":@(kVK_ANSI_KeypadMultiply),
            @"NumpadDivide":@(kVK_ANSI_KeypadDivide), @"NumpadEqual":@(kVK_ANSI_KeypadEquals)
        };
    });
    return keys;
}

static CGEventFlags modifier(CGKeyCode key) {
    switch (key) {
        case kVK_Shift: case kVK_RightShift: return kCGEventFlagMaskShift;
        case kVK_Option: case kVK_RightOption: return kCGEventFlagMaskAlternate;
        case kVK_Control: case kVK_RightControl: return kCGEventFlagMaskControl;
        case kVK_Command: case kVK_RightCommand: return kCGEventFlagMaskCommand;
        case kVK_Function: return kCGEventFlagMaskSecondaryFn;
        default: return 0;
    }
}

static BOOL number(id value) { return [value isKindOfClass:NSNumber.class] && isfinite([value doubleValue]); }

static NSDictionary *clipboardReply(NSDictionary *event, NSString *text) {
    NSNumber *clipId = event[@"clipId"];
    if (number(clipId)) return @{@"t":@"clip", @"text":text, @"clipId":clipId};
    return @{@"t":@"clip", @"text":text};
}
static int32_t wheel(double delta) { return (int32_t)lround(MAX(-10000., MIN(10000., -delta))); }
static const CGMouseButton buttons[] = {kCGMouseButtonLeft, kCGMouseButtonCenter, kCGMouseButtonRight};
static const CGEventType downTypes[] = {kCGEventLeftMouseDown, kCGEventOtherMouseDown, kCGEventRightMouseDown};
static const CGEventType upTypes[] = {kCGEventLeftMouseUp, kCGEventOtherMouseUp, kCGEventRightMouseUp};
static const CGEventType dragTypes[] = {kCGEventLeftMouseDragged, kCGEventOtherMouseDragged, kCGEventRightMouseDragged};

@implementation BDInput {
    CGEventSourceRef _source;
    BOOL _keys[128], _buttons[3];
    CGPoint _point, _clickPoint[3];
    NSTimeInterval _clickTime[3];
    int _clicks[3];
}

- (instancetype)init {
    if ((self = [super init])) _source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    return self;
}

- (void)dealloc { if (_source) CFRelease(_source); }

- (CGEventFlags)flags {
    CGEventFlags flags = 0;
    for (int i = 0; i < 128; ++i) if (_keys[i]) flags |= modifier(i);
    return flags;
}

- (void)post:(CGEventRef)event {
    if (!event) return;
    CGEventSetFlags(event, self.flags);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
}

- (void)key:(CGKeyCode)key down:(BOOL)down {
    if (key >= 128 || (!_keys[key] && !down)) return;
    BOOL repeat = _keys[key] && down;
    if (repeat && modifier(key)) return;
    CGEventRef event = CGEventCreateKeyboardEvent(_source, key, down);
    if (!event) return;
    _keys[key] = down;
    if (modifier(key)) CGEventSetType(event, kCGEventFlagsChanged);
    if (repeat) CGEventSetIntegerValueField(event, kCGKeyboardEventAutorepeat, 1);
    [self post:event];
}

- (void)button:(int)i down:(BOOL)down {
    if (i < 0 || i > 2 || down == _buttons[i]) return;
    CGEventRef event = CGEventCreateMouseEvent(_source, down ? downTypes[i] : upTypes[i], _point, buttons[i]);
    if (!event) return;
    _buttons[i] = down;
    if (down) {
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        BOOL multiple = now - _clickTime[i] <= NSEvent.doubleClickInterval &&
                        hypot(_point.x - _clickPoint[i].x, _point.y - _clickPoint[i].y) < 4;
        _clicks[i] = multiple ? MIN(3, _clicks[i] + 1) : 1;
        _clickTime[i] = now;
        _clickPoint[i] = _point;
    }
    CGEventSetIntegerValueField(event, kCGMouseEventClickState, _clicks[i]);
    [self post:event];
}

- (void)pointer:(NSDictionary *)event {
    if (!number(event[@"x"]) || !number(event[@"y"]) || CGRectIsEmpty(_bounds)) return;
    double x = [event[@"x"] doubleValue], y = [event[@"y"] doubleValue];
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    _point = CGPointMake(_bounds.origin.x + round(x * (_bounds.size.width - 1)),
                         _bounds.origin.y + round(y * (_bounds.size.height - 1)));
    NSString *type = event[@"t"];
    if ([type isEqual:@"button"]) {
        if (number(event[@"button"]) && number(event[@"down"])) [self button:[event[@"button"] intValue] down:[event[@"down"] boolValue]];
    } else if ([type isEqual:@"wheel"]) {
        if (!number(event[@"dy"]) || !number(event[@"dx"])) return;
        CGEventRef scroll = CGEventCreateScrollWheelEvent(_source, kCGScrollEventUnitPixel, 2,
                            wheel([event[@"dy"] doubleValue]), wheel([event[@"dx"] doubleValue]));
        if (scroll) { CGEventSetLocation(scroll, _point); [self post:scroll]; }
    } else {
        for (int i = 0; i < 3; ++i) {
            if (!_buttons[i]) continue;
            [self post:CGEventCreateMouseEvent(_source, dragTypes[i], _point, buttons[i])];
            return;
        }
        [self post:CGEventCreateMouseEvent(_source, kCGEventMouseMoved, _point, kCGMouseButtonLeft)];
    }
}

- (void)unicode:(NSString *)text {
    // Keep UTF-16 surrogate pairs together. Allow typing on lock screen for remote unlock.
    UniChar chars[20];
    for (NSUInteger at = 0; at < text.length;) {
        NSUInteger count = MIN(20u, text.length - at);
        if (at + count < text.length && CFStringIsSurrogateHighCharacter([text characterAtIndex:at + count - 1])) --count;
        [text getCharacters:chars range:NSMakeRange(at, count)];
        for (int down = 1; down >= 0; --down) {
            CGEventRef event = CGEventCreateKeyboardEvent(_source, 0, down);
            if (!event) continue;
            CGEventSetFlags(event, 0);
            CGEventKeyboardSetUnicodeString(event, count, chars);
            CGEventPost(kCGHIDEventTap, event);
            CFRelease(event);
        }
        at += count;
    }
}

- (void)apply:(NSDictionary *)event generation:(uint64_t)generation {
    NSString *type = event[@"t"];
    wakeDisplayIfNeeded();
    if ([type isEqual:@"key"]) {
        if (![event[@"code"] isKindOfClass:NSString.class] || !number(event[@"down"])) return;
        NSNumber *key = keyMap()[event[@"code"]];
        if (key) [self key:key.unsignedShortValue down:[event[@"down"] boolValue]];
    } else if ([type isEqual:@"move"] || [type isEqual:@"button"] || [type isEqual:@"wheel"]) {
        [self pointer:event];
    } else if ([type isEqual:@"text"] && [event[@"text"] isKindOfClass:NSString.class]) {
        [self unicode:event[@"text"]];
    } else if ([type isEqual:@"clipGet"] || [type isEqual:@"clipSet"]) {
        BOOL read = [type isEqual:@"clipGet"];
        NSPasteboard *board = NSPasteboard.generalPasteboard;
        NSString *text = read ? ([board stringForType:NSPasteboardTypeString] ?: @"") : event[@"text"];
        if (![text isKindOfClass:NSString.class]) return;
        if ([text lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > BD_CLIP_LIMIT) {
            BDError(generation, @"剪贴板文本超过 64 KiB，请缩短后重试。");
            return;
        }
        if (!BDCurrent(generation) || BDSecureInput() || !BDUnlocked() || !BDControlAvailable()) return;
        if (read) {
            BDStatus(generation, clipboardReply(event, text));
        } else {
            [board clearContents];
            if (![board setString:text forType:NSPasteboardTypeString]) BDError(generation, @"无法写入剪贴板，请重试。");
        }
    }
}

- (void)releaseAll {
    for (int i = 0; i < 3; ++i) if (_buttons[i]) [self button:i down:NO];
    for (int i = 0; i < 128; ++i) if (_keys[i] && !modifier(i)) [self key:i down:NO];
    for (int i = 0; i < 128; ++i) if (_keys[i]) [self key:i down:NO];
    memset(_clickTime, 0, sizeof _clickTime);
}
@end
