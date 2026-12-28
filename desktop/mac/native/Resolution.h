#pragma once
#import <Cocoa/Cocoa.h>

@interface BDResolution : NSObject
- (BOOL)resize:(CGDirectDisplayID)display width:(int)width height:(int)height;
- (BOOL)restore;
@end
