#import <Cocoa/Cocoa.h>

@interface OBPermissionGuide : NSObject
@property(nonatomic, readonly) NSWindow *window;
- (void)present;
- (void)refresh;
@end

void OBRequestAccess(BOOL screen);
