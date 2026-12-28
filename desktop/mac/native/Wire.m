#import "Wire.h"
#include <errno.h>
#include <signal.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static dispatch_queue_t writer;
static dispatch_semaphore_t mediaSlots, statusSlots;
static dispatch_block_t onDisconnect;
static _Atomic(uint64_t) epoch;
static atomic_bool closed, broken, agentMode;
static atomic_int activeInFD = STDIN_FILENO;
static atomic_int activeOutFD = STDOUT_FILENO;

uint64_t BDAdvance(void) { return atomic_fetch_add(&epoch, 1) + 1; }
bool BDCurrent(uint64_t generation) {
    return !atomic_load(&closed) && generation == atomic_load(&epoch);
}

static void disconnect(void) {
    if (!atomic_exchange(&broken, true) && onDisconnect) {
        dispatch_async(dispatch_get_main_queue(), onDisconnect);
    }
}

static bool writeBytesFD(int fd, const uint8_t *bytes, size_t n) {
    if (fd < 0) return false;
    while (n) {
        ssize_t done = write(fd, bytes, n);
        if (done < 0 && errno == EINTR) continue;
        if (done <= 0) return false;
        bytes += done;
        n -= done;
    }
    return true;
}

static void packet(uint8_t kind, NSData *data) {
    uint8_t header[5];
    if (atomic_load(&broken)) return;
    int fd = atomic_load(&activeOutFD);
    if (!BDPacketHeader(header, kind, data.length) || !writeBytesFD(fd, header, sizeof header) ||
        !writeBytesFD(fd, data.bytes, data.length)) disconnect();
}

bool BDSend(uint64_t generation, uint8_t kind, NSData *payload) {
    if (!BDCurrent(generation) || !payload.length || payload.length > BD_PACKET_LIMIT) return false;
    dispatch_semaphore_t slots = kind == 3 ? statusSlots : mediaSlots;
    if (dispatch_semaphore_wait(slots, DISPATCH_TIME_NOW)) return false;
    dispatch_async(writer, ^{
        if (BDCurrent(generation)) packet(kind, payload);
        dispatch_semaphore_signal(slots);
    });
    return true;
}

static NSData *json(NSDictionary *object) {
    return [NSJSONSerialization dataWithJSONObject:object options:0 error:NULL];
}

void BDStatus(uint64_t generation, NSDictionary *status) {
    if (!BDSend(generation, 3, json(status)) && BDCurrent(generation)) disconnect();
}

void BDError(uint64_t generation, NSString *message) {
    BDStatus(generation, @{@"t":@"error", @"message":message});
}

static void readLinesFD(int fd, void (^receive)(NSDictionary *)) {
    uint8_t buf[8192];
    NSMutableData *line = [NSMutableData data];
    while (!atomic_load(&closed) && !atomic_load(&broken)) {
        ssize_t count = read(fd, buf, sizeof buf);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        size_t start = 0;
        for (size_t i = 0; i < (size_t)count; ++i) {
            if (buf[i] != '\n' && i + 1 != (size_t)count) continue;
            [line appendBytes:buf + start length:i - start + (buf[i] != '\n')];
            start = i + 1;
            if (line.length > 512 * 1024) { disconnect(); return; }
            if (buf[i] != '\n' || !line.length) continue;
            @autoreleasepool {
                id obj = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
                if ([obj isKindOfClass:NSDictionary.class] && [obj[@"t"] isKindOfClass:NSString.class]) {
                    dispatch_sync(dispatch_get_main_queue(), ^{
                        if (!atomic_load(&closed) && !atomic_load(&broken)) receive(obj);
                    });
                }
                line.length = 0;
            }
        }
    }
    if (!atomic_load(&closed)) disconnect();
}

static void initQueuesOnce(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        signal(SIGPIPE, SIG_IGN);
        writer = dispatch_queue_create("de.openbear.BearDeskLab.out", DISPATCH_QUEUE_SERIAL);
        mediaSlots = dispatch_semaphore_create(12);
        statusSlots = dispatch_semaphore_create(16);
    });
}

void BDOpenWire(void (^receive)(NSDictionary *), void (^disconnected)(void)) {
    initQueuesOnce();
    atomic_store(&agentMode, false);
    atomic_store(&activeInFD, STDIN_FILENO);
    atomic_store(&activeOutFD, STDOUT_FILENO);
    atomic_store(&broken, false);
    onDisconnect = [disconnected copy];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool { readLinesFD(STDIN_FILENO, receive); }
    });
}

static int connectUnixSocket(const char *path) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        close(fd);
        return -1;
    }
    strlcpy(addr.sun_path, path, sizeof(addr.sun_path));
    if (connect(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

void BDOpenWireAgent(NSString *socketPath, void (^connected)(void), void (^receive)(NSDictionary *), void (^sessionEnded)(void)) {
    initQueuesOnce();
    atomic_store(&agentMode, true);
    onDisconnect = [sessionEnded copy];
    NSString *pathCopy = [socketPath copy];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        while (!atomic_load(&closed)) {
            int fd = connectUnixSocket(pathCopy.UTF8String);
            if (fd < 0) {
                usleep(350000);
                continue;
            }
            atomic_store(&activeInFD, fd);
            atomic_store(&activeOutFD, fd);
            atomic_store(&broken, false);
            if (connected) {
                dispatch_async(dispatch_get_main_queue(), connected);
            }
            @autoreleasepool {
                readLinesFD(fd, receive);
            }
            // Wait for queued writes on this fd to finish before closing.
            dispatch_sync(writer, ^{
                atomic_store(&activeInFD, -1);
                atomic_store(&activeOutFD, -1);
            });
            close(fd);
            usleep(120000);
        }
    });
}

void BDDisconnectSession(void) {
    int fd = atomic_load(&activeInFD);
    if (atomic_load(&agentMode) && fd >= 0) {
        shutdown(fd, SHUT_RDWR);
    }
    disconnect();
}

void BDFinish(BOOL notify, NSString *error) {
    if (atomic_load(&agentMode)) {
        // In persistent LaunchAgent mode, end the current viewer session cleanly without exiting the app.
        if (notify) {
            dispatch_async(writer, ^{
                if (error.length) packet(3, json(@{@"t":@"error", @"message":error}));
                packet(3, json(@{@"t":@"stop"}));
                int fd = atomic_load(&activeInFD);
                if (fd >= 0) shutdown(fd, SHUT_RDWR);
            });
        } else {
            BDDisconnectSession();
        }
        return;
    }
    if (atomic_exchange(&closed, true)) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC),
                   dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ _exit(0); });
    dispatch_async(writer, ^{
        if (notify) {
            if (error.length) packet(3, json(@{@"t":@"error", @"message":error}));
            packet(3, json(@{@"t":@"stop"}));
        }
        _exit(0);
    });
}
