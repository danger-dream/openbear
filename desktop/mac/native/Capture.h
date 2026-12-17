#pragma once
#import <Cocoa/Cocoa.h>

@interface BDCapture : NSObject
@property(nonatomic, readonly) CGDirectDisplayID displayID;
@property(nonatomic, copy) void (^onDisplay)(NSDictionary *status, CGRect bounds);
@property(nonatomic, copy) void (^onFailure)(NSString *message);
- (instancetype)initWithConfig:(NSDictionary *)config generation:(uint64_t)generation;
- (void)startKeepingDisplay:(CGDirectDisplayID)previous;
- (void)requestKeyframe;
- (void)updateBitrate:(int)kbps;
- (void)close;
@end
