#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#define BD_PACKET_LIMIT (12u * 1024 * 1024)
#define BD_CLIP_LIMIT (64u * 1024)
#define BD_PCM_FRAMES 960u  /* 20 ms at 48 kHz */

static inline bool BDPacketHeader(uint8_t header[5], uint8_t kind, size_t length) {
    if (kind < 1 || kind > 3 || !length || length > BD_PACKET_LIMIT) return false;
    header[0] = kind;
    header[1] = (uint8_t)(length >> 24);
    header[2] = (uint8_t)(length >> 16);
    header[3] = (uint8_t)(length >> 8);
    header[4] = (uint8_t)length;
    return true;
}

/* Consume one length-prefixed H.264 NAL. Never trust a length to fit the AU. */
static inline bool BDNextNAL(const uint8_t **data, size_t *left, int width,
                             const uint8_t **nal, size_t *size) {
    if (width < 1 || width > 4 || *left <= (size_t)width) return false;
    size_t n = 0;
    for (int i = 0; i < width; ++i) n = (n << 8) | (*data)[i];
    if (!n || n > *left - width) return false;
    *nal = *data + width;
    *size = n;
    *data += width + n;
    *left -= width + n;
    return true;
}

static inline int16_t BDPCM16(const uint8_t *src, bool floating) {
    if (!floating) {
        int16_t sample;
        memcpy(&sample, src, sizeof sample);
        return sample;
    }
    float sample;
    memcpy(&sample, src, sizeof sample);
    if (sample != sample) return 0;
    if (sample >= 1.0f) return INT16_MAX;
    if (sample <= -1.0f) return INT16_MIN;
    return (int16_t)(sample * 32768.0f);
}

static inline void BDPCMFrame(uint8_t *dst, const uint8_t *l, const uint8_t *r, bool floating) {
    uint16_t left = (uint16_t)BDPCM16(l, floating);
    uint16_t right = (uint16_t)BDPCM16(r, floating);
    dst[0] = (uint8_t)left;
    dst[1] = (uint8_t)(left >> 8);
    dst[2] = (uint8_t)right;
    dst[3] = (uint8_t)(right >> 8);
}
