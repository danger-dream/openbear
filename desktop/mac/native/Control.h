#pragma once
#import <Cocoa/Cocoa.h>

BOOL BDUnlocked(void);
BOOL BDControlAvailable(void);
BOOL BDSecureInput(void);

@interface BDInput : NSObject
@property(nonatomic) CGRect bounds;
- (void)apply:(NSDictionary *)event generation:(uint64_t)generation;
- (void)releaseAll;
@end
