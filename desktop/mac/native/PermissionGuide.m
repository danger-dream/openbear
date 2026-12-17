#import "PermissionGuide.h"
#import "Control.h"
#import <ApplicationServices/ApplicationServices.h>

void OBRequestAccess(BOOL screen) {
    if (screen) {
        if (!CGPreflightScreenCaptureAccess()) CGRequestScreenCaptureAccess();
    } else if (!AXIsProcessTrusted()) {
        NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES};
        AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
    } else if (!CGPreflightPostEventAccess()) {
        CGRequestPostEventAccess();
    }
}

static NSTextField *label(NSView *parent, NSRect frame, NSString *text, CGFloat size, BOOL strong) {
    NSTextField *field = [NSTextField labelWithString:text];
    field.font = [NSFont systemFontOfSize:size weight:strong ? NSFontWeightSemibold : NSFontWeightRegular];
    field.textColor = strong ? NSColor.labelColor : NSColor.secondaryLabelColor;
    field.frame = frame;
    [parent addSubview:field];
    return field;
}

static NSImageView *image(NSView *parent, NSRect frame, NSImage *icon) {
    NSImageView *view = [NSImageView imageViewWithImage:icon];
    view.imageScaling = NSImageScaleProportionallyUpOrDown;
    view.frame = frame;
    [parent addSubview:view];
    return view;
}

@implementation OBPermissionGuide {
    NSTextField *_summary, *_hint;
    NSButton *_screen, *_control, *_dismiss, *_pending;
    NSView *_screenOK, *_controlOK;
    NSTimeInterval _fallbackAt, _closeAt;
}

- (NSButton *)row:(NSView *)parent y:(CGFloat)y screen:(BOOL)screen {
    NSString *name = screen ? @"屏幕录制" : @"辅助功能";
    NSString *detail = screen ? @"允许查看这台 Mac 的屏幕" : @"允许控制键盘和鼠标";
    NSImage *symbol = [NSImage imageWithSystemSymbolName:screen ? @"display" : @"accessibility" accessibilityDescription:nil];
    image(parent, NSMakeRect(14, y + 21, 24, 24), symbol);
    label(parent, NSMakeRect(49, y + 34, 230, 20), name, 14, YES);
    label(parent, NSMakeRect(49, y + 13, 244, 19), detail, 12, NO);
    NSButton *button = [NSButton buttonWithTitle:@"开启…" target:self action:@selector(request:)];
    button.frame = NSMakeRect(303, y + 17, 96, 32);
    [button setAccessibilityLabel:[@"开启" stringByAppendingString:name]];
    [parent addSubview:button];
    NSView *ok = [[NSView alloc] initWithFrame:NSMakeRect(316, y + 18, 82, 30)];
    NSImage *check = [NSImage imageWithSystemSymbolName:@"checkmark.circle.fill" accessibilityDescription:nil];
    image(ok, NSMakeRect(0, 6, 18, 18), check).contentTintColor = NSColor.systemGreenColor;
    label(ok, NSMakeRect(23, 5, 57, 20), @"已允许", 13, YES).textColor = NSColor.systemGreenColor;
    [parent addSubview:ok];
    if (screen) _screenOK = ok;
    else _controlOK = ok;
    return button;
}

- (void)loadWindow {
    NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 458, 302)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable
        backing:NSBackingStoreBuffered defer:NO];
    _window = win;
    win.releasedWhenClosed = NO;
    win.restorable = NO;
    win.title = @"OpenBear Desktop";
    win.titlebarAppearsTransparent = YES;
    win.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenAuxiliary;
    NSView *body = win.contentView;
    image(body, NSMakeRect(17, 224, 65, 65), NSApp.applicationIconImage);
    label(body, NSMakeRect(95, 255, 342, 26), @"设置远程桌面权限", 18, YES);
    _summary = label(body, NSMakeRect(95, 230, 346, 21), @"", 13, NO);
    NSBox *box = [[NSBox alloc] initWithFrame:NSMakeRect(22, 71, 414, 138)];
    box.boxType = NSBoxCustom;
    box.borderWidth = 1;
    box.borderColor = NSColor.separatorColor;
    box.fillColor = NSColor.controlBackgroundColor;
    box.cornerRadius = 11;
    box.contentViewMargins = NSZeroSize;
    [body addSubview:box];
    NSBox *line = [[NSBox alloc] initWithFrame:NSMakeRect(15, 67, 382, 1)];
    line.boxType = NSBoxSeparator;
    [box.contentView addSubview:line];
    _screen = [self row:box.contentView y:68 screen:YES];
    _control = [self row:box.contentView y:0 screen:NO];
    _hint = label(body, NSMakeRect(22, 17, 306, 37), @"", 12, NO);
    _hint.maximumNumberOfLines = 2;
    _hint.lineBreakMode = NSLineBreakByWordWrapping;
    _dismiss = [NSButton buttonWithTitle:@"稍后设置" target:win action:@selector(performClose:)];
    _dismiss.frame = NSMakeRect(340, 20, 102, 32);
    _dismiss.keyEquivalent = @"\e";
    [body addSubview:_dismiss];
    [win center];
}

- (void)hint:(NSString *)message {
    _hint.stringValue = message;
    CGFloat height = MIN(38, ceil([_hint sizeThatFits:NSMakeSize(306, 38)].height));
    _hint.frame = NSMakeRect(22, floor(36 - height / 2), 306, height);
}

- (void)present {
    if (!BDUnlocked()) return;
    BOOL screen = CGPreflightScreenCaptureAccess(), control = BDControlAvailable();
    if (screen && control) return;
    if (!_window) [self loadWindow];
    if (!_window.isVisible) {
        _pending = nil;
        _fallbackAt = _closeAt = 0;
        [self hint:@"请在系统设置中允许 OpenBear Desktop。"];
    }
    [self updateScreen:screen control:control];
    if (self.window.miniaturized) [self.window deminiaturize:nil];
    [NSApp activate];
    [self.window makeKeyAndOrderFront:nil];
    [self.window orderFrontRegardless];
}

- (void)openSettings:(NSButton *)button {
    _fallbackAt = 0;
    NSString *pane = button == _screen ? @"Privacy_ScreenCapture" : @"Privacy_Accessibility";
    NSURL *url = [NSURL URLWithString:[@"x-apple.systempreferences:com.apple.preference.security?" stringByAppendingString:pane]];
    NSWorkspace *ws = NSWorkspace.sharedWorkspace;
    [ws activateFileViewerSelectingURLs:@[NSBundle.mainBundle.bundleURL]];
    if ([ws openURL:url]) {
        [self hint:button == _screen ? @"在上方录屏列表中开启 OpenBear Desktop。\n如未列出，可重新申请或从访达拖入。" :
            @"找不到应用时，把访达中选中的 OpenBear Desktop 拖入设置列表。"];
    } else {
        [self hint:@"请打开“系统设置 → 隐私与安全性”，再从访达中添加 OpenBear Desktop。"];
    }
}

- (void)requestScreen {
    // Request as the installed app in a fresh process, even if Settings removed an older grant mid-session.
    NSWorkspaceOpenConfiguration *config = NSWorkspaceOpenConfiguration.configuration;
    config.createsNewApplicationInstance = YES;
    config.activates = NO;
    config.addsToRecentItems = NO;
    config.arguments = @[@"--request-screen"];
    [NSWorkspace.sharedWorkspace openApplicationAtURL:NSBundle.mainBundle.bundleURL configuration:config completionHandler:nil];
}

- (void)request:(NSButton *)button {
    if (!BDUnlocked()) { [_window close]; return; }
    if (button == _screen ? CGPreflightScreenCaptureAccess() : BDControlAvailable()) { [self refresh]; return; }
    if (button == _control && button == _pending) { [self openSettings:button]; return; }
    _pending = button;
    _fallbackAt = 0;
    [self hint:@"请在系统提示中允许 OpenBear Desktop。"];
    if (button == _screen) [self requestScreen];
    else OBRequestAccess(NO);
    _fallbackAt = NSProcessInfo.processInfo.systemUptime + 1.5;
    [self refresh];
}

- (void)updateScreen:(BOOL)screen control:(BOOL)control {
    if ((_pending == _screen && screen) || (_pending == _control && control)) {
        _pending = nil;
        _fallbackAt = 0;
        [self hint:@"请在系统设置中允许 OpenBear Desktop。"];
    }
    _screen.hidden = screen;
    _control.hidden = control;
    _screenOK.hidden = !screen;
    _controlOK.hidden = !control;
    _screen.title = _pending == _screen ? @"重新申请…" : @"开启…";
    [_screen setAccessibilityLabel:_pending == _screen ? @"重新申请屏幕录制" : @"开启屏幕录制"];
    _control.title = _pending == _control ? @"打开设置" : @"开启…";
    _screen.keyEquivalent = screen ? @"" : @"\r";
    _control.keyEquivalent = screen && !control ? @"\r" : @"";
    _summary.stringValue = !screen ? @"仅查看桌面时，只需允许屏幕录制。" : control ? @"可以查看和控制这台 Mac。" : @"现在可以仅查看桌面。";
    _dismiss.title = screen ? @"完成" : @"稍后设置";
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (screen && control) {
        [self hint:@"权限已生效。"];
        if (!_closeAt) _closeAt = now + 1;
        else if (now >= _closeAt) [_window close];
    } else {
        _closeAt = 0;
        if (_pending && _fallbackAt && now >= _fallbackAt) {
            _fallbackAt = 0;
            // Do not pull focus away from a system prompt or another application.
            if (NSApp.isActive && self.window.isKeyWindow) [self openSettings:_pending];
            else if (_pending == _screen) [self hint:@"请在系统设置中开启 OpenBear Desktop 的屏幕录制。列表中没有应用时，点“重新申请”。"];
            else [self hint:@"未看到提示？点“打开设置”可在访达中定位应用。"];
        }
    }
}

- (void)refresh {
    if (!_window.isVisible) return;
    if (!BDUnlocked()) { [_window close]; return; }
    [self updateScreen:CGPreflightScreenCaptureAccess() control:BDControlAvailable()];
}
@end
