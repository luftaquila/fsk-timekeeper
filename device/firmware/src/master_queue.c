#include "master_queue.h"

#include <string.h>

#include "errlog.h"
#include "usb.h"

void mq_init(mq_t *q)
{
    memset(q, 0, sizeof(*q));
    q->next_hseq = 1;
}

int mq_full(const mq_t *q)
{
    return q->count >= MASTER_EVENT_QUEUE_LEN;
}

unsigned mq_depth(const mq_t *q)
{
    return q->count;
}

static mq_record_t *tail_slot(mq_t *q)
{
    if (mq_full(q)) {
        if (q->overflow != UINT16_MAX) { q->overflow++; }
        el_note(EL_QUEUE_FULL);
        return NULL;
    }
    return &q->item[(q->head + q->count) % MASTER_EVENT_QUEUE_LEN];
}

/* E bound: 111 header + 107 count and five ticks + 11 CRC/LF/NUL. */
static_assert(PU_LINE_MAX >= 229 && UL_EDGES_MAX == 5, "all queued records fit E");

static int commit(mq_t *q, mq_record_t *it)
{
    it->hseq = q->next_hseq;
    q->count++;
    if (++q->next_hseq == 0) { q->next_hseq = 1; }
    return 1;
}

int mq_push_uplink(mq_t *q, uint32_t node_id, uint64_t sensor_boot_id, const uplink_pl_t *u,
                   float rssi, float snr)
{
    if (!node_id || !(rssi >= -999.0f && rssi <= 999.0f && snr >= -999.0f && snr <= 999.0f)) { return 0; }
    mq_record_t *it = tail_slot(q);
    if (!it) { return 0; }
    *it = (mq_record_t){ .node_id = node_id, .sensor_boot_id = sensor_boot_id,
                         .u = *u, .rssi = rssi, .snr = snr };
    return commit(q, it);
}

int mq_push_timebase_end(mq_t *q, uint64_t master_boot_id, uint64_t tick)
{
    mq_record_t *it = tail_slot(q);
    if (!it) { return 0; }
    *it = (mq_record_t){ .u = {.master_boot_id = master_boot_id, .tick = tick} };
    return commit(q, it);
}

const mq_item_t *mq_head(mq_t *q)
{
    if (!q->count) { return NULL; }
    mq_item_t *h = &q->cache;
    if (h->hseq) { return h; }
    const mq_record_t *r = &q->item[q->head];
    int len = r->node_id ?
        pu_format_uplink(h->line, sizeof(h->line), r->hseq, r->node_id, r->sensor_boot_id,
                         &r->u, r->rssi, r->snr, &h->crc) :
        pu_format_timebase_end(h->line, sizeof(h->line), r->hseq, r->u.master_boot_id, r->u.tick, &h->crc);
    if (len < 0) { return NULL; }
    h->master_boot_id = r->u.master_boot_id;
    h->hseq = r->hseq;
    h->emitted = 0;
    return h;
}

int mq_ack(mq_t *q, uint32_t hseq, uint64_t master_boot_id, uint32_t crc)
{
    /* Re-acks of a popped line (the host saw a re-send) are harmless; other mismatches count. */
    const mq_item_t *h = mq_head(q);
    if (!h) { return 0; }
    if ((int32_t)(hseq - h->hseq) < 0) { return 0; }
    if (h->hseq == hseq && h->master_boot_id == master_boot_id && h->crc == crc) {
        q->head = (q->head + 1u) % MASTER_EVENT_QUEUE_LEN;
        q->cache.hseq = 0;
        q->count--;
        return 1;
    }
    q->ack_mismatch++;
    el_note(EL_ACK_MISMATCH);
    return 0;
}

void mq_pump(mq_t *q, uint32_t now_ms)
{
    if (!usb_console_ready() || !mq_head(q)) { return; }
    mq_item_t *h = &q->cache;
    if (h->emitted && (uint32_t)(now_ms - h->last_emit_ms) < MASTER_USB_RETRY_MS) { return; }
    if (usb_write(h->line)) {
        h->emitted = 1;
        h->last_emit_ms = now_ms;
    }
}
