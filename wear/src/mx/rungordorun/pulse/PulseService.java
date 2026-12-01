package mx.rungordorun.pulse;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

/**
 * Reads the watch's heart-rate sensor and passes it on once a second through
 * {@link HeartRatePeripheral}. It runs as a foreground service so it keeps going
 * with the screen off, for as long as a workout lasts.
 */
public class PulseService extends Service implements SensorEventListener {
    private static final String TAG = "GordoPulse";
    private static final String CHANNEL = "pulse";
    private static final long SEND_EVERY_MS = 1000;
    private static final long READING_STALE_MS = 12000; // older than this, a reading is no longer sent
    private static final long MAX_AWAKE_MS = 4 * 60 * 60 * 1000L; // never hold the watch awake longer

    // What the screen shows. Written here, read by MainActivity.
    static volatile boolean running;
    static volatile int bpm;
    static volatile int linked;
    static volatile String status = "";
    static volatile Runnable onChange;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private SensorManager sensors;
    private HeartRatePeripheral peripheral;
    private PowerManager.WakeLock wakeLock;
    private int lastBpm;
    private long lastReadingAt;
    private boolean noSensor;
    private int readings;
    private volatile boolean offWrist;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            boolean fresh = lastBpm > 0 && SystemClock.elapsedRealtime() - lastReadingAt < READING_STALE_MS;
            int now = fresh ? lastBpm : 0;
            peripheral.send(now, now > 0);
            bpm = now;
            publish();
            handler.postDelayed(this, SEND_EVERY_MS);
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (running) return START_NOT_STICKY;
        try {
            startForeground(1, notification(),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH | ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
        } catch (RuntimeException e) {
            // Missing permission, or started while the app was not on screen.
            Log.w(TAG, "could not start in the foreground", e);
            status = "Open the app and allow its permissions";
            notifyScreen();
            stopSelf();
            return START_NOT_STICKY;
        }
        running = true;

        PowerManager power = getSystemService(PowerManager.class);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gordopulse:sending");
        wakeLock.acquire(MAX_AWAKE_MS);

        sensors = getSystemService(SensorManager.class);
        Sensor heart = sensors == null ? null : sensors.getDefaultSensor(Sensor.TYPE_HEART_RATE);
        noSensor = heart == null || !sensors.registerListener(this, heart, SensorManager.SENSOR_DELAY_FASTEST);

        peripheral = new HeartRatePeripheral(this, this::publish);
        peripheral.start();
        handler.post(tick);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(tick);
        if (sensors != null) sensors.unregisterListener(this);
        if (peripheral != null) peripheral.stop();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (running) {
            running = false;
            bpm = 0;
            linked = 0;
            status = "Stopped";
            notifyScreen();
        }
        super.onDestroy();
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        float value = event.values.length > 0 ? event.values[0] : 0;
        offWrist = event.accuracy == SensorManager.SENSOR_STATUS_NO_CONTACT;
        lastBpm = offWrist || value < 1 ? 0 : Math.round(value);
        lastReadingAt = SystemClock.elapsedRealtime();
        // A line now and then is enough to see from a PC (adb logcat) what the sensor is doing.
        if (readings++ % 30 == 0) Log.i(TAG, "heart rate " + value + ", accuracy " + event.accuracy);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        offWrist = accuracy == SensorManager.SENSOR_STATUS_NO_CONTACT;
        if (offWrist) lastBpm = 0;
    }

    /** Works out the status line and tells the screen to redraw. May be called from any thread. */
    private void publish() {
        HeartRatePeripheral p = peripheral;
        if (p == null || !running) return;
        linked = p.linked();
        if (p.error != null) status = p.error;
        else if (noSensor) status = "No heart rate sensor";
        else if (offWrist) status = "Put the watch on to read your pulse";
        else if (linked > 0) status = bpm > 0 ? "Sending to the app" : "Linked. Reading pulse";
        else if (p.advertising) status = "Ready: tap Bpm in the app";
        else status = "Starting";
        notifyScreen();
    }

    private static void notifyScreen() {
        Runnable r = onChange;
        if (r != null) r.run();
    }

    private Notification notification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Sending pulse", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(
                this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_pulse)
                .setContentTitle("Gordo Pulse")
                .setContentText("Sending your pulse")
                .setContentIntent(open)
                .setOngoing(true)
                .build();
    }
}
