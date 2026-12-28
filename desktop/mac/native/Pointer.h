#pragma once
#import <Cocoa/Cocoa.h>

/* The viewer draws the pointer itself, where its own mouse is, so that it
 * follows the hand. The helper tells it the pointer's image, once per change,
 * and where the pointer is, for when the viewer only watches or the desktop
 * moves it. Runs on the main queue. */
@interface BDPointer : NSObject
/* The message for the pointer over bounds (global coordinates) when it
 * differs from the last one sent, else nil. drawn: the video shows it. */
- (NSData *)messageOn:(CGRect)bounds drawn:(BOOL)drawn;
/* The last message did not go out: the next one tells everything again. */
- (void)unsent;
@end

/* A cursor message: image and its hot spot only when the image changed
 * (nil otherwise), x and y from 0 to 1, negative off the display. */
NSData *BDCursorMessage(BOOL drawn, NSString *image, int hx, int hy, double x, double y);
