#import "../native/Pointer.m"
#include <assert.h>

static NSDictionary *decode(NSData *data) {
    assert(data);
    NSDictionary *o = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    assert([o isKindOfClass:NSDictionary.class]);
    return o;
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSData *m = BDCursorMessage(YES, @"data:image/png;base64,AA==", 3, 7, 0.25, 0.5);
        assert(!strncmp(m.bytes, "{\"t\":\"cursor\"", 13));
        NSDictionary *o = decode(m);
        assert([o[@"drawn"] isEqual:@YES] && [o[@"visible"] isEqual:@YES]);
        assert([o[@"image"] isEqual:@"data:image/png;base64,AA=="] && [o[@"hx"] intValue] == 3 && [o[@"hy"] intValue] == 7);
        assert([o[@"x"] doubleValue] == 0.25 && [o[@"y"] doubleValue] == 0.5);
        o = decode(BDCursorMessage(NO, nil, 0, 0, -1, -1));
        assert(!o[@"image"] && !o[@"x"] && [o[@"drawn"] isEqual:@NO]);

        // The real pointer: its image first, then nothing until something changes.
        BDPointer *p = [BDPointer new];
        CGRect everywhere = CGRectMake(-100000, -100000, 200000, 200000);
        o = decode([p messageOn:everywhere drawn:NO]);
        assert([o[@"image"] hasPrefix:@"data:image/png;base64,"] && o[@"x"]);
        assert(![p messageOn:everywhere drawn:NO]);
        o = decode([p messageOn:everywhere drawn:YES]);
        assert(!o[@"image"] && [o[@"drawn"] isEqual:@YES]);
        [p unsent];
        assert(decode([p messageOn:everywhere drawn:YES])[@"image"]);
        puts("PointerTest PASS");
    }
    return 0;
}
