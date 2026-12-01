package mx.rungordorun.pulse;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/**
 * The one screen: the current pulse, what is going on, and a Start / Stop button.
 * Opening the app starts sending straight away.
 */
public class MainActivity extends Activity {
    private static final int ASK_PERMISSIONS = 7;
    private static final int ACCENT = 0xFF3FE0D0;
    private static final int MUTED = 0xFF7FB0AB;
    /** Without these the pulse can be neither read nor sent. Notifications are asked for too, but optional. */
    private static final String[] NEEDED = {
        Manifest.permission.BODY_SENSORS,
        Manifest.permission.BLUETOOTH_ADVERTISE,
        Manifest.permission.BLUETOOTH_CONNECT,
    };

    private TextView bpmView;
    private TextView statusView;
    private Button button;
    private String notice; // a message from this screen, shown instead of the service's status

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        buildScreen();
        if (savedInstanceState == null && !PulseService.running) start();
    }

    @Override
    protected void onResume() {
        super.onResume();
        PulseService.onChange = () -> runOnUiThread(this::render);
        render();
    }

    @Override
    protected void onPause() {
        PulseService.onChange = null;
        super.onPause();
    }

    private void buildScreen() {
        int width = getResources().getDisplayMetrics().widthPixels;
        int inset = Math.round(width * 0.13f); // keeps everything inside a round screen

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        column.setBackgroundColor(Color.BLACK);
        column.setPadding(inset, inset, inset, inset);

        TextView title = text("PULSE", 11, ACCENT);
        title.setLetterSpacing(0.25f);
        title.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        column.addView(title);

        bpmView = text("--", 54, Color.WHITE);
        bpmView.setTypeface(Typeface.create("sans-serif-light", Typeface.NORMAL));
        bpmView.setIncludeFontPadding(false);
        column.addView(bpmView);

        statusView = text("", 12, MUTED);
        statusView.setMaxLines(2);
        statusView.setMinLines(2);
        column.addView(statusView);

        // An outlined pill like the main app's buttons (the watch's default button is white on white here).
        GradientDrawable pill = new GradientDrawable();
        pill.setCornerRadius(width);
        pill.setColor(0x223FE0D0);
        pill.setStroke(Math.max(2, Math.round(width * 0.006f)), ACCENT);
        button = new Button(this);
        button.setBackground(pill);
        button.setTextColor(ACCENT);
        button.setStateListAnimator(null);
        button.setMinHeight(0);
        button.setMinimumHeight(0);
        button.setPadding(Math.round(width * 0.11f), Math.round(width * 0.035f), Math.round(width * 0.11f), Math.round(width * 0.035f));
        button.setLetterSpacing(0.15f);
        button.setAllCaps(true);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        button.setOnClickListener(v -> {
            if (PulseService.running) stop();
            else start();
        });
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        params.topMargin = Math.round(width * 0.02f);
        column.addView(button, params);

        setContentView(column);
    }

    private TextView text(String value, int sp, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        view.setGravity(Gravity.CENTER);
        return view;
    }

    private void render() {
        boolean running = PulseService.running;
        bpmView.setText(running && PulseService.bpm > 0 ? String.valueOf(PulseService.bpm) : "--");
        bpmView.setTextColor(running && PulseService.linked > 0 ? ACCENT : Color.WHITE);
        statusView.setText(notice != null ? notice : running ? PulseService.status : "Not sending");
        button.setText(running ? "Stop" : "Start");
    }

    private void start() {
        List<String> missing = new ArrayList<>();
        for (String permission : NEEDED) {
            if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) missing.add(permission);
        }
        if (!missing.isEmpty()) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                missing.add(Manifest.permission.POST_NOTIFICATIONS);
            }
            requestPermissions(missing.toArray(new String[0]), ASK_PERMISSIONS);
            return;
        }
        notice = null;
        startForegroundService(new Intent(this, PulseService.class));
        if (bpmView != null) render();
    }

    private void stop() {
        stopService(new Intent(this, PulseService.class));
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode != ASK_PERMISSIONS) return;
        for (String permission : NEEDED) {
            if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
                notice = "Allow Sensors and Nearby devices, then tap Start";
                render();
                return;
            }
        }
        start();
    }
}
