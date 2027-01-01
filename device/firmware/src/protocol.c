#include "protocol.h"
#include "config.h"

#include <string.h>

/* Packed fields keep the nRF's little-endian layout; helpers handle differing wire widths. */
static void put48(uint8_t *p, uint64_t v)
{
    for (unsigned i = 0; i < 6; i++) { p[i] = (uint8_t)(v >> (8u * i)); }
}

static uint64_t get48(const uint8_t *p)
{
    uint64_t v = 0;
    for (unsigned i = 0; i < 6; i++) { v |= (uint64_t)p[i] << (8u * i); }
    return v;
}

/* Six slots of 17 values (IDLE, REQUEST, DATA/OFFER/CONFIRM[0..4]) in 30 bits; top two stay 0. */
static int schedule_code(uint8_t role)
{
    if (role == SLOT_ROLE_IDLE) { return 0; }
    if (role == SLOT_ROLE_REQUEST) { return 1; }
    unsigned i = SLOT_ENTRY(role);
    if (i >= MAX_NODES) { return -1; }
    switch (SLOT_ROLE(role)) {
    case SLOT_ROLE_DATA: return 2 + (int)i;
    case SLOT_ROLE_OFFER: return 7 + (int)i;
    case SLOT_ROLE_CONFIRM: return 12 + (int)i;
    default: return -1;
    }
}

static uint8_t schedule_role(unsigned code)
{
    if (code == 0) { return SLOT_ROLE_IDLE; }
    if (code == 1) { return SLOT_ROLE_REQUEST; }
    if (code < 7) { return (uint8_t)(SLOT_ROLE_DATA | (code - 2u)); }
    if (code < 12) { return (uint8_t)(SLOT_ROLE_OFFER | (code - 7u)); }
    return (uint8_t)(SLOT_ROLE_CONFIRM | (code - 12u));
}

int protocol_payload_size(uint8_t type, int model_len)
{
    switch (type) {
    case PKT_TYPE_BEACON:
        if (model_len == sizeof(beacon_pl_t)) { return PL_BEACON; }
        if (model_len == sizeof(admission_beacon_t)) { return PL_ADMISSION; }
        break;
    case PKT_TYPE_UPLINK: if (model_len == sizeof(uplink_pl_t)) { return PL_UPLINK; } break;
    case PKT_TYPE_JOIN: if (model_len == sizeof(join_pl_t)) { return PL_JOIN; } break;
    case PKT_TYPE_OFFER: if (model_len == sizeof(offer_pl_t)) { return PL_OFFER; } break;
    case PKT_TYPE_CONFIRM: if (model_len == sizeof(confirm_pl_t)) { return PL_CONFIRM; } break;
    }
    return -1;
}

/* Slot block: 5 × (link_id:22, ack_seq:16), 5 × rx_delta:21, 1 reserved bit. */
#define SLOT_BLOCK_END 46
#define SCHEDULE_AT (SLOT_BLOCK_END + 4 * MAX_NODES)
#define MAX_RX_DELTA (1u + (SLOT_LEN_MS - LBT_LISTEN_MS) * TICKS_PER_MS)
static_assert(MAX_RX_DELTA < (1u << 21), "slot offset fits");
static_assert(PL_BEACON == SLOT_BLOCK_END + 1 && PL_ADMISSION == SCHEDULE_AT + 5, "beacon sizes");

static void put_bits(uint8_t *dst, unsigned *bit, unsigned width, uint32_t value)
{
    for (unsigned i = 0; i < width; ++i, ++*bit) {
        dst[*bit / 8] |= (uint8_t)(((value >> i) & 1u) << (*bit % 8));
    }
}

static uint32_t get_bits(const uint8_t *src, unsigned *bit, unsigned width)
{
    uint32_t value = 0;
    for (unsigned i = 0; i < width; ++i, ++*bit) {
        value |= ((src[*bit / 8] >> (*bit % 8)) & 1u) << i;
    }
    return value;
}

#define UL_PACK_FLAGS (HEALTH_EVENT_REQUIRED | EVENT_INTERPOLATED | EVENT_TIME_UNKNOWN)

int protocol_encode(uint8_t *out, int cap, uint8_t type, const void *model, int model_len)
{
    int n = protocol_payload_size(type, model_len);
    if (n < 0 || cap < n) { return -1; }
    if (type == PKT_TYPE_BEACON) {
        const beacon_pl_t *b = model;
        out[0] = b->seq; out[1] = b->flags;
        put48(out + 2, b->m_tx_prev); out[8] = b->cp_req;
        unsigned bit = 0;
        memset(out + 9, 0, (size_t)n - 9);
        for (unsigned i = 0; i < MAX_NODES; i++) {
            if (b->slot[i].link_id > LINK_ID_MAX) { return -1; }
            put_bits(out + 9, &bit, 22, b->slot[i].link_id);
            put_bits(out + 9, &bit, 16, b->slot[i].ack_seq);
            if (n == PL_ADMISSION) { memcpy(out + SLOT_BLOCK_END + 4*i, &b->slot[i].node_id, 4); }
        }
        for (unsigned j = 0; j < MAX_NODES; j++) {
            if (b->rx_delta[j] > MAX_RX_DELTA || (b->rx_delta[j] && !(b->flags & BEACON_TX_PREV_VALID))) { return -1; }
            put_bits(out + 9, &bit, 21, b->rx_delta[j]);
        }
        if (n == PL_ADMISSION) {
            const admission_beacon_t *a = model;
            uint32_t packed = 0;
            for (unsigned i = 0; i < 6; i++) {
                int code = schedule_code(a->schedule[i]);
                if (code < 0) { return -1; }
                packed |= (uint32_t)code << (5u * i);
            }
            for (unsigned i = 0; i < 4; i++) { out[SCHEDULE_AT + i] = (uint8_t)(packed >> (8u * i)); }
            out[SCHEDULE_AT + 4] = a->pending;
        }
    } else if (type == PKT_TYPE_UPLINK) {
        const uplink_pl_t *u = model;
        if (u->kind > UL_KIND_CHECKPOINT || (u->flags & ~UL_PACK_FLAGS) || u->beacon_ctr > 0xffffffu) { return -1; }
        /* Flag bits 4/5 are unused; store the two-bit kind there. */
        out[0] = (uint8_t)(u->flags | (u->kind << 4));
        memcpy(out + 1, &u->ev_seq, 2);
        memcpy(out + 3, &u->capture_seq, 4);
        put48(out + 7, u->tick);
        memcpy(out + 13, &u->sync_age_ms, 2);
        memcpy(out + 15, &u->u, 17);
        if (u->kind == UL_KIND_LOSS) {
            put48(out + 19, u->u.loss.end_tick);
            memset(out + 25, 0, 7); /* unused tail of the fixed-size union */
        }
        memcpy(out + 32, &u->diag, sizeof(u->diag));
        for (unsigned i = 0; i < 3; i++) { out[51 + i] = (uint8_t)(u->beacon_ctr >> (8u * i)); }
    } else {
        memcpy(out, model, (size_t)n);
    }
    return n;
}

int protocol_decode(void *model, int model_len, uint8_t type, const uint8_t *in, int len)
{
    int n = protocol_payload_size(type, model_len);
    if (n < 0 || len != n) { return -1; }
    if (type == PKT_TYPE_BEACON) {
        admission_beacon_t a = {0};
        a.base.seq = in[0]; a.base.flags = in[1];
        a.base.m_tx_prev = get48(in + 2); a.base.cp_req = in[8];
        if ((in[SLOT_BLOCK_END - 1] & 0x80u) || (n == PL_BEACON && in[SLOT_BLOCK_END])) { return -1; }
        unsigned bit = 0;
        for (unsigned i = 0; i < MAX_NODES; i++) {
            uint32_t link = get_bits(in + 9, &bit, 22);
            for (unsigned k = 0; k < i; k++) {
                if (link && link == a.base.slot[k].link_id) { return -1; }
            }
            a.base.slot[i].link_id = link;
            a.base.slot[i].ack_seq = (uint16_t)get_bits(in + 9, &bit, 16);
            if (n == PL_ADMISSION) { memcpy(&a.base.slot[i].node_id, in + SLOT_BLOCK_END + 4*i, 4); }
        }
        for (unsigned j = 0; j < MAX_NODES; j++) {
            a.base.rx_delta[j] = get_bits(in + 9, &bit, 21);
            if (a.base.rx_delta[j] > MAX_RX_DELTA ||
                (a.base.rx_delta[j] && !(a.base.flags & BEACON_TX_PREV_VALID))) { return -1; }
        }
        if (n == PL_ADMISSION) {
            uint32_t packed = 0;
            for (unsigned i = 0; i < 4; i++) { packed |= (uint32_t)in[SCHEDULE_AT + i] << (8u * i); }
            if (packed >> 30) { return -1; }
            for (unsigned i = 0; i < 6; i++) {
                unsigned code = (packed >> (5u * i)) & 31u;
                if (code > 16u) { return -1; }
                a.schedule[i] = schedule_role(code);
            }
            a.pending = in[SCHEDULE_AT + 4];
        }
        memcpy(model, &a, (size_t)model_len);
    } else if (type == PKT_TYPE_UPLINK) {
        if (in[0] & 0x80u) { return -1; }
        uplink_pl_t u = {0};
        u.kind = (in[0] >> 4) & 3u; u.flags = in[0] & UL_PACK_FLAGS;
        memcpy(&u.ev_seq, in + 1, 2);
        memcpy(&u.capture_seq, in + 3, 4);
        u.tick = get48(in + 7);
        memcpy(&u.sync_age_ms, in + 13, 2);
        memcpy(&u.u, in + 15, 17);
        if (u.kind == UL_KIND_LOSS) {
            memset(&u.u, 0, sizeof(u.u));
            memcpy(&u.u.loss.end_seq, in + 15, 4);
            u.u.loss.end_tick = get48(in + 19);
        }
        memcpy(&u.diag, in + 32, sizeof(u.diag));
        for (unsigned i = 0; i < 3; i++) { u.beacon_ctr |= (uint32_t)in[51 + i] << (8u * i); }
        memcpy(model, &u, sizeof(u));
    } else {
        memcpy(model, in, (size_t)n);
    }
    return 0;
}
