#pragma once
#import <Foundation/Foundation.h>
#import "Media.h"

/* Input and lifecycle callbacks run on the main queue. Media may arrive on
 * arbitrary queues. Changing generation discards queued stale packets. */
void BDOpenWire(void (^receive)(NSDictionary *), void (^disconnected)(void));
void BDOpenWireAgent(NSString *socketPath, void (^connected)(void), void (^receive)(NSDictionary *), void (^sessionEnded)(void));
void BDDisconnectSession(void);
uint64_t BDAdvance(void);
bool BDCurrent(uint64_t generation);
bool BDSend(uint64_t generation, uint8_t kind, NSData *payload);
void BDStatus(uint64_t generation, NSDictionary *status);
void BDError(uint64_t generation, NSString *message);
void BDFinish(BOOL notify, NSString *error);
