#include <assert.h>
#include <stdio.h>
#include <string.h>
#define CAPTURE_HOST_TEST
#include "../src/capture.c"

NRF_GPIO_Type test_gpio[2];
NRF_TIMER_Type test_timer1, test_timer3;
NRF_GPIOTE_Type test_gpiote;
NRF_COMP_Type test_comp;
NRF_PPI_Type test_ppi;
static uint32_t count, read_no, inject_on;
static uint32_t micros, ready_at, timeouts;
int board_hfclk_xtal(void) { return 1; }
uint32_t board_micros(void)
{
    if (++micros == ready_at && test_comp.TASKS_START) { test_comp.EVENTS_READY = 1; }
    return micros;
}
void el_note(el_code_t code) { assert(code == EL_HW_TIMEOUT); timeouts++; }

static void edge(uint32_t tick)
{
    count++;
    test_timer1.CC[CAP_CC_SENS] = tick;
    test_timer1.CC[CAP_CC_NOW] = tick + 1;
    test_comp.EVENTS_DOWN = 1;
}
uint32_t capture_test_count(void)
{
    if (++read_no == inject_on) { edge(test_timer1.CC[CAP_CC_SENS] + 10); }
    return count;
}
static void reset(void)
{
    memset(&test_timer1, 0, sizeof test_timer1);
    memset(&test_timer3, 0, sizeof test_timer3);
    memset(&test_gpiote, 0, sizeof test_gpiote);
    memset(&test_ppi, 0, sizeof test_ppi);
    memset(&test_comp, 0, sizeof test_comp);
    micros = timeouts = 0;
    ready_at = 4;
    s_head = s_tail = 0;
    s_loss_pending = s_loss_unknown = 0;
    s_sensor_seq = count = read_no = inject_on = 0;
    s_base = s_prev = s_overflow = 0;
}
static void arm(void)
{
    assert(capture_sensor_prepare());
    capture_init();
    capture_sensor_enable();
    assert(test_timer3.MODE == TIMER_MODE_MODE_Counter);
    assert(test_ppi.FORK[CAP_PPI_SENS].TEP == (uint32_t)&test_timer3.TASKS_COUNT);
}
int main(void)
{
    uint64_t tick, end; uint32_t seq, last; int xtal;
    reset();
    test_comp.EVENTS_READY = 1;
    micros = UINT32_MAX - 100u;
    ready_at = 3000;
    assert(!capture_sensor_prepare() && timeouts == 1);
    assert(test_comp.TASKS_STOP && !test_comp.ENABLE && !test_comp.INTENSET);
    assert(!test_ppi.CHENSET && !test_timer1.TASKS_START && !test_timer3.TASKS_START);
    test_comp.EVENTS_DOWN = 1;
    test_comp.PSEL = 7;
    test_gpio[0].PIN_CNF[2] = test_gpio[1].PIN_CNF[13] = UINT32_MAX;
    ready_at = micros + 4;
    arm();
    assert(test_comp.ENABLE == 2 && test_comp.EVENTS_READY && !test_comp.EVENTS_DOWN);
    assert(test_gpio[0].PIN_CNF[2] == 2 && test_gpio[1].PIN_CNF[13] == 2);
    assert(test_comp.PSEL == 0 && test_comp.REFSEL == 4 && test_comp.MODE == 2);
    assert(test_comp.TH == (35u | (41u << 8)));
    assert(test_comp.INTENSET == COMP_INTENSET_DOWN_Msk && !test_gpiote.INTENSET);
    assert(test_ppi.CHENSET & (1u << CAP_PPI_SENS));
    assert(test_ppi.CH[CAP_PPI_SENS].EEP == (uint32_t)&test_comp.EVENTS_DOWN);
    assert(test_ppi.CH[CAP_PPI_SENS].TEP == (uint32_t)&test_timer1.TASKS_CAPTURE[CAP_CC_SENS]);
    assert(test_ppi.CH[CAP_PPI_DIO1].EEP == (uint32_t)&test_gpiote.EVENTS_IN[CAP_GPIOTE_DIO1]);
    assert(capture_sensor_checkpoint(&tick, &seq) && seq == 0);
    puts("PASS capture_comp_startup_retry");

    reset(); capture_init(); capture_pps_enable();
    assert(!test_comp.ENABLE && !test_comp.TASKS_START);
    assert(test_ppi.CH[CAP_PPI_PPS].EEP == (uint32_t)&test_gpiote.EVENTS_IN[CAP_GPIOTE_PPS]);
    assert(test_ppi.CH[CAP_PPI_PPS].TEP == (uint32_t)&test_timer1.TASKS_CAPTURE[CAP_CC_PPS]);
    assert(test_ppi.CH[CAP_PPI_DIO1].EEP == (uint32_t)&test_gpiote.EVENTS_IN[CAP_GPIOTE_DIO1]);
    puts("PASS capture_master_gpiote");

    reset(); arm();
    edge(100); COMP_LPCOMP_IRQHandler();
    assert(capture_sensor_get(&tick, &seq, &xtal) && seq == 1 && tick == 100 && xtal);
    edge(200); edge(300); edge(400); COMP_LPCOMP_IRQHandler();
    assert(!capture_sensor_get(&tick, &seq, &xtal));
    assert(!capture_sensor_checkpoint(&tick, &seq));
    assert(capture_sensor_loss(&tick, &end, &seq, &last) == CAPTURE_LOSS_UNKNOWN);
    assert(seq == 2 && last == 4 && capture_sensor_overflow() == 3);
    assert(capture_sensor_checkpoint(&tick, &seq) && seq == 4);
    edge(500); COMP_LPCOMP_IRQHandler();
    assert(capture_sensor_get(&tick, &seq, &xtal) && seq == 5 && tick == 500);
    puts("PASS capture_masked_edges");

    reset(); arm(); edge(100); inject_on = 2; COMP_LPCOMP_IRQHandler();
    assert(capture_sensor_loss(&tick, &end, &seq, &last) == CAPTURE_LOSS_UNKNOWN);
    assert(seq == 1 && last == 2);
    COMP_LPCOMP_IRQHandler();
    assert(!capture_sensor_get(&tick, &seq, &xtal));
    assert(capture_sensor_checkpoint(&tick, &seq));
    reset(); arm(); inject_on = 2;
    assert(!capture_sensor_checkpoint(&tick, &seq));
    COMP_LPCOMP_IRQHandler();
    assert(capture_sensor_get(&tick, &seq, &xtal) && seq == 1);
    puts("PASS capture_snapshot_races");

    reset(); arm();
    assert(!capture_sensor_get(&tick, &seq, &xtal));
    edge(100); COMP_LPCOMP_IRQHandler();
    edge(200); edge(300); COMP_LPCOMP_IRQHandler();
    assert(!capture_sensor_loss(&tick, &end, &seq, &last));
    assert(capture_sensor_get(&tick, &seq, &xtal) && seq == 1 && tick == 100);
    assert(capture_sensor_loss(&tick, &end, &seq, &last) == CAPTURE_LOSS_UNKNOWN);
    assert(seq == 2 && last == 3);
    assert(capture_sensor_checkpoint(&tick, &seq) && seq == 3);
    puts("PASS capture_before_loss");

    reset(); arm();
    for (unsigned i = 1; i <= 70; i++) { edge(i * 100); COMP_LPCOMP_IRQHandler(); }
    for (unsigned i = 1; i <= 63; i++) {
        assert(capture_sensor_get(&tick, &seq, &xtal) && seq == i && tick == i * 100);
    }
    assert(capture_sensor_loss(&tick, &end, &seq, &last) == CAPTURE_LOSS_KNOWN);
    assert(seq == 64 && last == 70 && tick == 6400 && end == 7000);
    assert(capture_sensor_checkpoint(&tick, &seq) && seq == 70);
    reset(); arm(); count = s_sensor_seq = UINT32_MAX - 1u;
    edge(100); COMP_LPCOMP_IRQHandler(); edge(200); COMP_LPCOMP_IRQHandler();
    assert(capture_sensor_get(&tick, &seq, &xtal) && seq == UINT32_MAX);
    assert(capture_sensor_get(&tick, &seq, &xtal) && seq == 0);
    puts("PASS capture_overflow_wrap");
    return 0;
}
