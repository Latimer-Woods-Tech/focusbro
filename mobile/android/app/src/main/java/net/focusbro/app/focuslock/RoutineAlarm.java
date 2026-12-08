package net.focusbro.app.focuslock;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.util.Calendar;

/**
 * The morning nudge: an exact alarm when the person allowed exact alarms (already in the manifest for check-ins), an inexact
 * one otherwise. When it fires it posts an ORDINARY notification that opens the native routine screen: no full-screen intent,
 * no lock-screen takeover (spec r4 §2.6, AL-S4). Every PendingIntent is FLAG_IMMUTABLE (Arch PF-G1 condition).
 */
public final class RoutineAlarm extends BroadcastReceiver {

    static final String CHANNEL = "routine";
    static final int NOTIFICATION_ID = 7101;

    /** True when today's routine has already been skipped or every step is done, so today's nudge must not fire. */
    static boolean isSuppressedToday(RoutineStore store, String today) {
        if (store.skippedToday(today)) return true;
        boolean[] done = store.doneToday(today);
        if (done.length == 0) return false;
        for (boolean d : done) {
            if (!d) return false;
        }
        return true;
    }

    /**
     * Pure alarm-fire decision seam exercised by {@link #onReceive(Context, Intent)}: notifies iff a routine is active and today
     * is neither skipped nor fully completed, and returns {@code true} whenever the routine remains active so tomorrow stays armed.
     */
    static boolean onAlarmFired(RoutineStore store, String today, Runnable notifier) {
        Routine r = store.load();
        if (r == null) return false;
        if (!isSuppressedToday(store, today)) {
            notifier.run();
        }
        return true;
    }

    /**
     * Compute the next alarm timestamp in epoch millis: today at {@code r.hour:r.minute:00.000} when still in the future
     * AND today is not already skipped or completed in {@code store}; otherwise tomorrow at {@code r.hour:r.minute:00.000}.
     */
    static long nextTriggerMillis(Routine r, RoutineStore store, String today, Calendar now) {
        Calendar at = (Calendar) now.clone();
        at.set(Calendar.HOUR_OF_DAY, r.hour);
        at.set(Calendar.MINUTE, r.minute);
        at.set(Calendar.SECOND, 0);
        at.set(Calendar.MILLISECOND, 0);
        boolean suppressToday = store != null && today != null && isSuppressedToday(store, today);
        if (at.getTimeInMillis() <= now.getTimeInMillis() || suppressToday) {
            at.add(Calendar.DAY_OF_YEAR, 1);
        }
        return at.getTimeInMillis();
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        RoutineStore store = Prefs.store(context);
        if (!onAlarmFired(store, Prefs.today(), () -> notifyRoutine(context))) return;
        Routine r = store.load();
        if (r != null) schedule(context, r);
    }

    /** Arm the next occurrence (today if still ahead and unsuppressed, else tomorrow). Safe to call repeatedly: one PendingIntent, replaced. */
    public static void schedule(Context context, Routine r) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        long triggerAtMillis = nextTriggerMillis(r, Prefs.store(context), Prefs.today(), Calendar.getInstance());
        PendingIntent pi = alarmIntent(context);
        boolean exact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms();
        if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
        else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
    }

    public static void cancel(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(alarmIntent(context));
        NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID);
    }

    static PendingIntent alarmIntent(Context context) {
        Intent i = new Intent(context, RoutineAlarm.class);
        return PendingIntent.getBroadcast(context, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static void notifyRoutine(Context context) {
        // Notifications denied (Android 13+): post nothing; the routine still opens from the launcher shortcut (spec r4 §2.4).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Morning routine", NotificationManager.IMPORTANCE_DEFAULT));
        }
        Intent open = new Intent(context, RoutineActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent content = PendingIntent.getActivity(context, 1, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder b = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(net.focusbro.app.R.drawable.ic_stat_focusbro)
            .setContentTitle("Your morning routine")
            .setContentText("Open it when you're ready. You can skip today.")
            .setContentIntent(content)
            .setAutoCancel(true);
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, b.build());
        } catch (SecurityException e) {
            // Permission revoked between the check and the post: nothing is shown; the shortcut still works.
        }
    }
}
