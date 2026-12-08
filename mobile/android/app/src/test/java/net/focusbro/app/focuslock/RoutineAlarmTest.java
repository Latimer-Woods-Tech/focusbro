package net.focusbro.app.focuslock;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Calendar;
import java.util.TimeZone;
import org.junit.Test;

/**
 * Law 1 removal-sensitive unit tests for {@link RoutineAlarm} pre-wake skip/completion suppression and next-trigger calculation.
 * Removing either the skip check or the all-steps-done check in {@link RoutineAlarm} MUST fail this suite.
 */
public class RoutineAlarmTest {

    private static final TimeZone UTC = TimeZone.getTimeZone("UTC");

    private static Routine twoStepRoutineAt0700() {
        return Routine.of(
            7,
            0,
            Arrays.asList(new String[] {"today-list", ""}, new String[] {"manual", "Drink water"}));
    }

    private static Calendar utcCalendar(int year, int month1Based, int day, int hour, int minute, int second) {
        Calendar cal = Calendar.getInstance(UTC);
        cal.clear();
        cal.set(year, month1Based - 1, day, hour, minute, second);
        cal.set(Calendar.MILLISECOND, 0);
        return cal;
    }

    @Test
    public void preWakeSkipAdvancesScheduledTriggerToTomorrowAndSuppressesTodayFire() {
        RoutineStore store = new RoutineStore(new MemKv());
        Routine routine = twoStepRoutineAt0700();
        store.save(routine);

        Calendar preWake0615 = utcCalendar(2026, 12, 8, 6, 15, 0);
        long today0700 = utcCalendar(2026, 12, 8, 7, 0, 0).getTimeInMillis();
        long tomorrow0700 = utcCalendar(2026, 12, 9, 7, 0, 0).getTimeInMillis();

        // Before skipping: 06:15 schedules today at 07:00 and an alarm fire notifies.
        assertFalse(RoutineAlarm.isSuppressedToday(store, "2026-12-08"));
        assertEquals(today0700, RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-08", preWake0615));
        int[] firedCount = {0};
        assertTrue(RoutineAlarm.onAlarmFired(store, "2026-12-08", () -> firedCount[0]++));
        assertEquals("unsuppressed morning routine must notify", 1, firedCount[0]);

        // User skips today's routine at 06:15 (before 07:00 wake time):
        // 1) nextTriggerMillis advances straight to tomorrow 07:00 instead of today 07:00
        // 2) onAlarmFired suppresses today's notification while still returning true to keep tomorrow armed
        store.skipToday("2026-12-08");
        assertTrue(RoutineAlarm.isSuppressedToday(store, "2026-12-08"));
        assertEquals(
            "skipping before wake time must advance scheduled alarm to tomorrow",
            tomorrow0700,
            RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-08", preWake0615));

        firedCount[0] = 0;
        assertTrue(
            "suppressed today must still return true so tomorrow's alarm stays armed",
            RoutineAlarm.onAlarmFired(store, "2026-12-08", () -> firedCount[0]++));
        assertEquals("skipped routine must NOT post today's notification", 0, firedCount[0]);

        // Tomorrow rolls over cleanly and fires again.
        Calendar nextMorning0615 = utcCalendar(2026, 12, 9, 6, 15, 0);
        assertFalse(RoutineAlarm.isSuppressedToday(store, "2026-12-09"));
        assertEquals(tomorrow0700, RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-09", nextMorning0615));
        assertTrue(RoutineAlarm.onAlarmFired(store, "2026-12-09", () -> firedCount[0]++));
        assertEquals(1, firedCount[0]);
    }

    @Test
    public void preWakeAllStepsDoneAdvancesScheduledTriggerToTomorrowWhilePartialProgressKeepsTodayArmed() {
        RoutineStore store = new RoutineStore(new MemKv());
        Routine routine = twoStepRoutineAt0700();
        store.save(routine);

        Calendar preWake0620 = utcCalendar(2026, 12, 8, 6, 20, 0);
        long today0700 = utcCalendar(2026, 12, 8, 7, 0, 0).getTimeInMillis();
        long tomorrow0700 = utcCalendar(2026, 12, 9, 7, 0, 0).getTimeInMillis();

        // 1 of 2 steps done before wake time: NOT yet complete, so today 07:00 stays armed.
        assertTrue(store.ticked("2026-12-08"));
        assertFalse(RoutineAlarm.isSuppressedToday(store, "2026-12-08"));
        assertEquals(today0700, RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-08", preWake0620));
        int[] firedCount = {0};
        assertTrue(RoutineAlarm.onAlarmFired(store, "2026-12-08", () -> firedCount[0]++));
        assertEquals("partial completion must still fire today's reminder", 1, firedCount[0]);

        // Completing the remaining manual step before wake time suppresses today and schedules tomorrow 07:00.
        assertTrue(store.completeManual("2026-12-08", 1));
        assertTrue(RoutineAlarm.isSuppressedToday(store, "2026-12-08"));
        assertEquals(
            "completing all steps before wake time must advance scheduled alarm to tomorrow",
            tomorrow0700,
            RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-08", preWake0620));

        firedCount[0] = 0;
        assertTrue(RoutineAlarm.onAlarmFired(store, "2026-12-08", () -> firedCount[0]++));
        assertEquals("fully completed routine must NOT post today's notification", 0, firedCount[0]);
    }

    @Test
    public void atOrAfterWakeTimeSchedulesTomorrowAndDisabledStoreDoesNotNotifyOrReschedule() {
        RoutineStore store = new RoutineStore(new MemKv());
        Routine routine = twoStepRoutineAt0700();
        store.save(routine);

        long tomorrow0700 = utcCalendar(2026, 12, 9, 7, 0, 0).getTimeInMillis();
        Calendar exactWake0700 = utcCalendar(2026, 12, 8, 7, 0, 0);
        Calendar postWake0830 = utcCalendar(2026, 12, 8, 8, 30, 0);

        assertEquals(tomorrow0700, RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-08", exactWake0700));
        assertEquals(tomorrow0700, RoutineAlarm.nextTriggerMillis(routine, store, "2026-12-08", postWake0830));

        store.disable();
        int[] firedCount = {0};
        assertFalse(RoutineAlarm.onAlarmFired(store, "2026-12-08", () -> firedCount[0]++));
        assertEquals(0, firedCount[0]);
    }
}
