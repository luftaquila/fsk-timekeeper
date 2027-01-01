#include "secure.h"

#include <string.h>

#include "board.h"
#include "errlog.h"
#include "protocol.h"
#include "keystore.h"
#include "monocypher.h"
#include "entropy.h"

/* Nonce domain byte ('W' for FSK-WL) separates this use of the key. */
#define NONCE_DOMAIN 0x57u

static uint8_t  KEY[KEYSTORE_KEY_LEN];
static int      g_provisioned;
static int      g_have_boot_id;
static uint64_t g_boot_id;
static uint32_t g_tx_ctr;
static uint32_t g_prng;

static uint32_t g_rng_retry_ms;
static uint8_t g_challenges[5][16];
static unsigned g_challenge_count, g_challenge_fill;

static void put64(uint8_t *p, uint64_t v)
{
    for (unsigned i = 0; i < 8u; i++) { p[i] = (uint8_t)(v >> (8u * i)); }
}

static int control_type(uint8_t type)
{
    return type == PKT_TYPE_BEACON || type == PKT_TYPE_JOIN || type == PKT_TYPE_OFFER;
}

static void control_key_version(uint8_t out[32], uint8_t type, uint64_t boot, uint8_t version)
{
    uint8_t context[16] = {'F','S','K',version,'C',type,0,0};
    /* Only beacon keys bind the master epoch; join/offer payloads carry fresh challenges. */
    put64(context + 8, type == PKT_TYPE_BEACON ? boot : 0);
    crypto_blake2b_keyed(out, 32, KEY, sizeof(KEY), context, sizeof(context));
}

static void control_key(uint8_t out[32], uint8_t type, uint64_t boot)
{
    control_key_version(out, type, boot, PROTO_VER);
}

int sec_link_keys(sec_link_keys_t *out, uint64_t master_boot, uint32_t node_id,
                  uint64_t sensor_boot, const uint8_t ns[16], const uint8_t nm[16], uint32_t link_id)
{
    if (!g_provisioned || node_id == NODE_MASTER || link_id == 0) { return 0; }
    uint8_t context[68] = {'F','S','K',PROTO_VER,'L',0,0,0};
    put64(context + 8, master_boot);
    for (unsigned i = 0; i < 4; i++) { context[16+i] = (uint8_t)(node_id >> (8*i)); }
    put64(context + 20, sensor_boot);
    memcpy(context + 28, ns, 16);
    memcpy(context + 44, nm, 16);
    put64(context + 60, link_id); /* retain the KDF layout, zero-extend the 32-bit link */
    context[5] = PKT_TYPE_UPLINK;
    crypto_blake2b_keyed(out->data, 32, KEY, sizeof(KEY), context, sizeof(context));
    context[5] = PKT_TYPE_CONFIRM;
    crypto_blake2b_keyed(out->confirm, 32, KEY, sizeof(KEY), context, sizeof(context));
    crypto_wipe(context, sizeof(context));
    return 1;
}

void sec_init(void)
{
    g_have_boot_id = entropy_boot_id(&g_boot_id);
    g_tx_ctr = 0;
    crypto_wipe(g_challenges, sizeof(g_challenges));
    g_challenge_count = g_challenge_fill = 0;
    g_rng_retry_ms = board_millis() + 1000u;
    g_prng = (uint32_t)g_boot_id ^ (uint32_t)(g_boot_id >> 32) ^ board_micros() ^ 0x9E3779B9u;
    sec_reload();
}

void sec_service(uint32_t now_ms)
{
    if (!g_have_boot_id) {
        if ((int32_t)(now_ms - g_rng_retry_ms) < 0) { return; }
        g_have_boot_id = entropy_boot_id(&g_boot_id);
        g_rng_retry_ms = board_millis() + 1000u;
        if (g_have_boot_id) { g_prng = (uint32_t)g_boot_id ^ (uint32_t)(g_boot_id >> 32); }
        return;
    }
    if (!g_provisioned || g_challenge_count == 5u) { return; }
    uint8_t byte;
    int r = entropy_poll(&byte);
    if (r < 0) { g_challenge_fill = 0; }
    if (r > 0) {
        g_challenges[g_challenge_count][g_challenge_fill++] = byte;
        if (g_challenge_fill == 16u) { g_challenge_count++; g_challenge_fill = 0; }
    }
}

int sec_challenge(uint8_t out[16])
{
    if (!g_challenge_count) { return 0; }
    memcpy(out, g_challenges[0], 16);
    /* Include the partially collected last entry when shifting the pool. */
    memmove(g_challenges, g_challenges + 1, (--g_challenge_count) * 16u + g_challenge_fill);
    return 1;
}

int sec_counter_exhausted(void) { return g_tx_ctr >= 0xffffffu; }
uint32_t sec_wire_counter(const uint8_t *wire)
{
    const uint8_t *p = wire + (SEC_VT_TYPE(*wire) == PKT_TYPE_UPLINK ? 1 : 9);
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16;
}
int sec_accept_counter(uint32_t *high, uint32_t ctr)
{
    if (!ctr || ctr > 0xffffffu || ctr <= *high) { return 0; }
    *high = ctr;
    return 1;
}

int sec_boot_ready(void) { return g_have_boot_id; }
int sec_ready(void) { return g_provisioned && g_have_boot_id && g_tx_ctr < 0xffffffu; }

void sec_reload(void)
{
    g_provisioned = keystore_load(KEY);
}

int sec_provisioned(void) { return g_provisioned; }

uint64_t sec_boot_id(void) { return g_boot_id; }

uint32_t sec_random(void)
{
    /* xorshift32 */
    uint32_t x = g_prng ? g_prng : 0x6D2B79F5u;
    x ^= x << 13; x ^= x >> 17; x ^= x << 5;
    g_prng = x;
    return x;
}

static void build_nonce(uint8_t nonce[24], uint8_t type, uint32_t node_id,
                        uint64_t boot_id, uint32_t ctr)
{
    memset(nonce, 0, 24);
    nonce[0] = NONCE_DOMAIN;
    nonce[1] = type;
    memcpy(&nonce[2], &node_id, 4);
    memcpy(&nonce[6], &boot_id, 8);
    memcpy(&nonce[14], &ctr, 4);
}

int sec_seal_key(const uint8_t key[32], uint8_t *out, int out_cap, uint8_t type, uint32_t node_id,
                    const void *payload, int payload_len)
{
    if (type == PKT_TYPE_UPLINK) { return -1; }
    if (!g_provisioned || !g_have_boot_id) { return -4; }
    int has_node = SEC_TYPE_HAS_NODE(type);
    int hdr = has_node ? SEC_HDR_UL : SEC_HDR_DL;
    int packed_len = protocol_payload_size(type, payload_len);
    if (packed_len < 0 || packed_len > WIRE_MAX - hdr - SEC_MAC_LEN) { return -1; }
    int wire = hdr + packed_len + SEC_MAC_LEN;
    if (out_cap < wire) { return -1; }

    /* The 24-bit wire counter never wraps: refuse instead of reusing a nonce. */
    if (g_tx_ctr >= 0xFFFFFFu) { return -3; }
    uint8_t plain[WIRE_MAX];
    if (protocol_encode(plain, sizeof(plain), type, payload, payload_len) != packed_len) {
        crypto_wipe(plain, sizeof(plain));
        return -1;
    }
    uint32_t ctr = ++g_tx_ctr;

    /* Downlink is always the master's: NODE_MASTER goes into the nonce, never on the wire. */
    uint32_t nid = has_node ? node_id : NODE_MASTER;

    /* Cleartext header = AEAD associated data, little-endian; the 24-bit ctr's high byte is 0. */
    uint8_t *p = out;
    *p++ = SEC_VT(PROTO_VER, type);
    memcpy(p, &g_boot_id, 8); p += 8;
    *p++ = (uint8_t)(ctr & 0xFFu);
    *p++ = (uint8_t)((ctr >> 8) & 0xFFu);
    *p++ = (uint8_t)((ctr >> 16) & 0xFFu);
    if (has_node) { memcpy(p, &nid, 4); p += 4; }

    uint8_t nonce[24];
    build_nonce(nonce, type, nid, g_boot_id, ctr);

    crypto_aead_lock(out + hdr,               /* ciphertext */
                     out + hdr + packed_len,  /* mac (16) */
                     key, nonce,
                     out, (size_t)hdr,
                     plain, (size_t)packed_len);
    crypto_wipe(plain, sizeof(plain));
    return wire;
}

/* Authenticate the omitted node ID and both boot IDs as associated data. */
#define DATA_AD_SIZE (SEC_HDR_DATA + 4 + 8 + 8)
static void data_ad(uint8_t ad[DATA_AD_SIZE], const uint8_t *hdr, uint32_t id,
                    uint64_t sensor_boot, uint64_t master_boot)
{
    memcpy(ad, hdr, SEC_HDR_DATA);
    memcpy(ad + SEC_HDR_DATA, &id, 4);
    put64(ad + SEC_HDR_DATA + 4, sensor_boot);
    put64(ad + SEC_HDR_DATA + 12, master_boot);
}

int sec_seal_uplink(const uint8_t key[32], uint8_t *out, int out_cap, uint32_t node_id,
                    unsigned entry, const void *payload, int payload_len, int wire_len)
{
    if (!g_provisioned || !g_have_boot_id) { return -4; }
    if (!node_id || entry >= MAX_NODES || out_cap < wire_len ||
        (wire_len != WIRE_UPLINK && wire_len != WIRE_UPLINK_ADMISSION)) { return -1; }
    if (sec_counter_exhausted()) { return -3; }
    uint8_t plain[WIRE_UPLINK_ADMISSION - SEC_HDR_DATA - SEC_MAC_LEN] = {0};
    if (protocol_encode(plain, sizeof(plain), PKT_TYPE_UPLINK, payload, payload_len) != PL_UPLINK) { return -1; }
    const uplink_pl_t *u = payload;
    uint32_t ctr = ++g_tx_ctr;
    out[0] = SEC_VT(PROTO_VER, PKT_TYPE_UPLINK);
    memcpy(out + 1, &ctr, 3);
    out[SEC_DATA_ENTRY_OFFSET] = (uint8_t)entry;
    uint8_t nonce[24], ad[DATA_AD_SIZE];
    data_ad(ad, out, node_id, g_boot_id, u->master_boot_id);
    build_nonce(nonce, PKT_TYPE_UPLINK, node_id, g_boot_id, ctr);
    crypto_aead_lock(out + SEC_HDR_DATA, out + wire_len - SEC_MAC_LEN, key, nonce,
                     ad, sizeof(ad), plain, (size_t)(wire_len - SEC_HDR_DATA - SEC_MAC_LEN));
    crypto_wipe(plain, sizeof(plain));
    return wire_len;
}

int sec_unseal_uplink(const uint8_t key[32], const uint8_t *in, int n, sec_meta_t *meta,
                      void *out_payload, int payload_len, uint32_t node_id,
                      uint64_t sensor_boot, uint64_t master_boot)
{
    if (!g_provisioned) { return -3; }
    if (!node_id || payload_len != sizeof(uplink_pl_t) || (n != WIRE_UPLINK && n != WIRE_UPLINK_ADMISSION) ||
        in[0] != SEC_VT(PROTO_VER, PKT_TYPE_UPLINK) || in[SEC_DATA_ENTRY_OFFSET] >= MAX_NODES) { return -1; }
    uint32_t ctr = sec_wire_counter(in);
    if (!ctr) { return -1; }
    uint8_t nonce[24], ad[DATA_AD_SIZE], plain[WIRE_UPLINK_ADMISSION - SEC_HDR_DATA - SEC_MAC_LEN];
    int len = n - SEC_HDR_DATA - SEC_MAC_LEN;
    data_ad(ad, in, node_id, sensor_boot, master_boot);
    build_nonce(nonce, PKT_TYPE_UPLINK, node_id, sensor_boot, ctr);
    int r = crypto_aead_unlock(plain, in + n - SEC_MAC_LEN, key, nonce, ad, sizeof(ad),
                               in + SEC_HDR_DATA, (size_t)len) == 0 ? 0 : -2;
    if (!r) {
        for (int i = PL_UPLINK; i < len; i++) { if (plain[i]) { r = -1; break; } }
    }
    if (!r) { r = protocol_decode(out_payload, payload_len, PKT_TYPE_UPLINK, plain, PL_UPLINK); }
    if (!r) {
        ((uplink_pl_t *)out_payload)->master_boot_id = master_boot;
        *meta = (sec_meta_t){.type = PKT_TYPE_UPLINK, .node_id = node_id, .boot_id = sensor_boot, .ctr = ctr};
    }
    crypto_wipe(plain, sizeof(plain));
    return r;
}

int sec_seal(uint8_t *out, int out_cap, uint8_t type, uint32_t node_id,
             const void *payload, int payload_len)
{
    if (!control_type(type)) { return -5; }
    uint8_t key[32];
    control_key(key, type, g_boot_id);
    int r = sec_seal_key(key, out, out_cap, type, node_id, payload, payload_len);
    crypto_wipe(key, sizeof(key));
    return r;
}

/* hdr-byte header (with node id if has_node), payload_len ciphertext bytes, tag; 0 or -2 (MAC). */
static int open_sealed(const uint8_t key[32], const uint8_t *in, int hdr, int has_node, int payload_len,
                       uint8_t *plain, sec_meta_t *meta)
{
    uint8_t type = SEC_VT_TYPE(in[0]);
    const uint8_t *p = in + 1;
    uint64_t boot_id; memcpy(&boot_id, p, 8); p += 8;
    uint32_t ctr = (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16); p += 3;
    uint32_t nid = NODE_MASTER;
    if (has_node) { memcpy(&nid, p, 4); }

    uint8_t nonce[24];
    build_nonce(nonce, type, nid, boot_id, ctr);

    if (crypto_aead_unlock(plain,
                           in + hdr + payload_len, /* mac */
                           key, nonce,
                           in, (size_t)hdr,
                           in + hdr, (size_t)payload_len) != 0) {
        return -2;
    }
    meta->type = type;
    meta->node_id = nid;
    meta->boot_id = boot_id;
    meta->ctr = ctr;
    return 0;
}

int sec_unseal_key(const uint8_t key[32], const uint8_t *in, int in_len, sec_meta_t *meta,
               void *out_payload, int payload_len)
{
    if (!g_provisioned) { return -3; }
    if (in_len < 1 || SEC_VT_TYPE(in[0]) == PKT_TYPE_UPLINK) { return -1; }

    uint8_t vt = in[0];
    if (SEC_VT_VER(vt) != PROTO_VER) { return -4; }
    int has_node = SEC_TYPE_HAS_NODE(SEC_VT_TYPE(vt));
    int hdr = has_node ? SEC_HDR_UL : SEC_HDR_DL;
    int packed_len = protocol_payload_size(SEC_VT_TYPE(vt), payload_len);
    if (packed_len < 0 || packed_len > WIRE_MAX - hdr - SEC_MAC_LEN) { return -1; }
    int wire = hdr + packed_len + SEC_MAC_LEN;
    if (in_len != wire) { return -1; }
    int sealed_len = in_len - hdr - SEC_MAC_LEN;

    uint8_t plain[WIRE_MAX];
    if (!sec_wire_counter(in)) { return -1; }
    sec_meta_t decoded_meta;
    int r = open_sealed(key, in, hdr, has_node, sealed_len, plain, &decoded_meta);
    if (r == 0) { r = protocol_decode(out_payload, payload_len, SEC_VT_TYPE(vt), plain, packed_len); }
    if (r == 0) { *meta = decoded_meta; }
    crypto_wipe(plain, sizeof(plain));
    return r;
}

int sec_unseal(const uint8_t *in, int in_len, sec_meta_t *meta, void *out_payload, int payload_len)
{
    if (in_len < SEC_HDR_DL || !control_type(SEC_VT_TYPE(in[0]))) { return -1; }
    uint64_t boot; memcpy(&boot, in + 1, 8);
    uint8_t key[32];
    control_key(key, SEC_VT_TYPE(in[0]), boot);
    int r = sec_unseal_key(key, in, in_len, meta, out_payload, payload_len);
    crypto_wipe(key, sizeof(key));
    return r;
}

int sec_authentic_any_version(const uint8_t *in, int in_len)
{
    if (!g_provisioned || in_len < 1 || in_len > WIRE_MAX) { return 0; }
    /* No payload decode; only version-bound control keys derive from the fleet key alone. */
    uint8_t type = SEC_VT_TYPE(in[0]);
    if (!control_type(type)) { return 0; }
    int hdr = SEC_TYPE_HAS_NODE(type) ? SEC_HDR_UL : SEC_HDR_DL;
    int len = in_len - hdr - SEC_MAC_LEN;
    if (len < 0) { return 0; }
    uint64_t boot; memcpy(&boot, in + 1, 8);
    uint8_t key[32], plain[WIRE_MAX];
    sec_meta_t meta;
    control_key_version(key, type, boot, SEC_VT_VER(in[0]));
    int ok = open_sealed(key, in, hdr, SEC_TYPE_HAS_NODE(type), len, plain, &meta) == 0;
    crypto_wipe(key, sizeof(key));
    crypto_wipe(plain, sizeof(plain));
    return ok;
}
