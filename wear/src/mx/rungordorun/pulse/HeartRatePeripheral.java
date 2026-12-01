package mx.rungordorun.pulse;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattServer;
import android.bluetooth.BluetoothGattServerCallback;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.content.Context;
import android.os.BatteryManager;
import android.os.ParcelUuid;
import android.util.Log;

import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArraySet;

/**
 * Makes the watch look like a standard Bluetooth heart-rate strap: it advertises
 * the Heart Rate service (0x180D) and notifies Heart Rate Measurement (0x2A37)
 * to whoever links, the same way a Polar H10 does. A Battery service is offered
 * too, because apps commonly read it.
 */
final class HeartRatePeripheral {
    private static final String TAG = "GordoPulse";

    static final UUID HEART_SERVICE = std(0x180D);
    static final UUID HEART_MEASUREMENT = std(0x2A37);
    static final UUID BODY_SENSOR_LOCATION = std(0x2A38);
    static final UUID BATTERY_SERVICE = std(0x180F);
    static final UUID BATTERY_LEVEL = std(0x2A19);
    static final UUID CLIENT_CONFIG = std(0x2902);

    private static final byte LOCATION_WRIST = 2;
    // Heart Rate Measurement flags: "sensor contact is supported" and "contact detected".
    private static final int FLAG_CONTACT_SUPPORTED = 0x04;
    private static final int FLAG_CONTACT_DETECTED = 0x02;

    private final Context context;
    private final Runnable onChange;
    private final Set<BluetoothDevice> subscribers = new CopyOnWriteArraySet<>();
    private final ArrayDeque<BluetoothGattService> toAdd = new ArrayDeque<>();

    private BluetoothGattServer server;
    private BluetoothLeAdvertiser advertiser;
    private BluetoothGattCharacteristic measurement;

    /** Set when broadcasting could not start; shown on the watch. */
    volatile String error;
    volatile boolean advertising;

    HeartRatePeripheral(Context context, Runnable onChange) {
        this.context = context;
        this.onChange = onChange;
    }

    static UUID std(int shortId) {
        return UUID.fromString(String.format("%08x-0000-1000-8000-00805f9b34fb", shortId));
    }

    /** Encodes one Heart Rate Measurement: flags, then the rate as one byte (or two above 255). */
    static byte[] encode(int bpm, boolean contact) {
        int flags = FLAG_CONTACT_SUPPORTED | (contact ? FLAG_CONTACT_DETECTED : 0);
        if (bpm > 255) return new byte[] {(byte) (flags | 0x01), (byte) bpm, (byte) (bpm >> 8)};
        return new byte[] {(byte) flags, (byte) Math.max(0, bpm)};
    }

    /** Number of devices currently receiving the pulse. */
    int linked() {
        return subscribers.size();
    }

    void start() {
        error = null;
        BluetoothManager manager = context.getSystemService(BluetoothManager.class);
        BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            error = "Turn Bluetooth on";
            return;
        }
        advertiser = adapter.getBluetoothLeAdvertiser();
        if (advertiser == null) {
            error = "This watch cannot broadcast";
            return;
        }
        try {
            server = manager.openGattServer(context, callback);
            if (server == null) {
                error = "Bluetooth is busy";
                return;
            }
            // Services are added one at a time; advertising starts once the last one is in.
            toAdd.clear();
            toAdd.add(heartService());
            toAdd.add(batteryService());
            server.addService(toAdd.poll());
        } catch (SecurityException e) {
            error = "Allow Nearby devices";
        }
    }

    void stop() {
        try {
            if (advertiser != null) advertiser.stopAdvertising(advertiseCallback);
        } catch (RuntimeException e) {
            Log.w(TAG, "stop advertising", e);
        }
        try {
            if (server != null) server.close();
        } catch (RuntimeException e) {
            Log.w(TAG, "close server", e);
        }
        server = null;
        advertiser = null;
        advertising = false;
        subscribers.clear();
    }

    /** Sends the current rate to every linked device. A rate of 0 without contact means "no reading". */
    void send(int bpm, boolean contact) {
        BluetoothGattServer s = server;
        if (s == null || measurement == null || subscribers.isEmpty()) return;
        byte[] value = encode(bpm, contact);
        for (BluetoothDevice device : subscribers) {
            try {
                s.notifyCharacteristicChanged(device, measurement, false, value);
            } catch (RuntimeException e) {
                Log.w(TAG, "notify", e);
            }
        }
    }

    private BluetoothGattService heartService() {
        BluetoothGattService service = new BluetoothGattService(HEART_SERVICE, BluetoothGattService.SERVICE_TYPE_PRIMARY);
        measurement = new BluetoothGattCharacteristic(HEART_MEASUREMENT, BluetoothGattCharacteristic.PROPERTY_NOTIFY, 0);
        measurement.addDescriptor(new BluetoothGattDescriptor(
                CLIENT_CONFIG, BluetoothGattDescriptor.PERMISSION_READ | BluetoothGattDescriptor.PERMISSION_WRITE));
        service.addCharacteristic(measurement);
        service.addCharacteristic(new BluetoothGattCharacteristic(
                BODY_SENSOR_LOCATION, BluetoothGattCharacteristic.PROPERTY_READ, BluetoothGattCharacteristic.PERMISSION_READ));
        return service;
    }

    private BluetoothGattService batteryService() {
        BluetoothGattService service = new BluetoothGattService(BATTERY_SERVICE, BluetoothGattService.SERVICE_TYPE_PRIMARY);
        service.addCharacteristic(new BluetoothGattCharacteristic(
                BATTERY_LEVEL, BluetoothGattCharacteristic.PROPERTY_READ, BluetoothGattCharacteristic.PERMISSION_READ));
        return service;
    }

    private int batteryPercent() {
        BatteryManager battery = context.getSystemService(BatteryManager.class);
        int level = battery == null ? 0 : battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
        return Math.max(0, Math.min(100, level));
    }

    private void advertise() {
        AdvertiseSettings settings = new AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
                .setConnectable(true)
                .setTimeout(0)
                .build();
        // The service goes in the advertisement (apps filter on it); the name in the scan response.
        AdvertiseData data = new AdvertiseData.Builder().addServiceUuid(new ParcelUuid(HEART_SERVICE)).build();
        AdvertiseData response = new AdvertiseData.Builder().setIncludeDeviceName(true).build();
        try {
            advertiser.startAdvertising(settings, data, response, advertiseCallback);
        } catch (RuntimeException e) {
            error = "Could not broadcast";
            Log.w(TAG, "start advertising", e);
            onChange.run();
        }
    }

    private final AdvertiseCallback advertiseCallback = new AdvertiseCallback() {
        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            advertising = true;
            Log.i(TAG, "advertising as a heart-rate strap");
            onChange.run();
        }

        @Override
        public void onStartFailure(int errorCode) {
            if (errorCode == ADVERTISE_FAILED_ALREADY_STARTED) {
                advertising = true;
            } else {
                advertising = false;
                error = "Could not broadcast (" + errorCode + ")";
            }
            Log.w(TAG, "advertising failed: " + errorCode);
            onChange.run();
        }
    };

    private final BluetoothGattServerCallback callback = new BluetoothGattServerCallback() {
        @Override
        public void onServiceAdded(int status, BluetoothGattService service) {
            BluetoothGattService next = toAdd.poll();
            BluetoothGattServer s = server;
            if (s == null) return;
            if (next != null) s.addService(next);
            else advertise();
        }

        @Override
        public void onConnectionStateChange(BluetoothDevice device, int status, int newState) {
            Log.i(TAG, "connection state " + newState);
            if (newState != BluetoothProfile.STATE_CONNECTED) subscribers.remove(device);
            onChange.run();
        }

        @Override
        public void onCharacteristicReadRequest(BluetoothDevice device, int requestId, int offset, BluetoothGattCharacteristic characteristic) {
            UUID id = characteristic.getUuid();
            byte[] value;
            if (BODY_SENSOR_LOCATION.equals(id)) value = new byte[] {LOCATION_WRIST};
            else if (BATTERY_LEVEL.equals(id)) value = new byte[] {(byte) batteryPercent()};
            else value = null;
            respond(device, requestId, offset, value);
        }

        @Override
        public void onDescriptorReadRequest(BluetoothDevice device, int requestId, int offset, BluetoothGattDescriptor descriptor) {
            byte[] value = !CLIENT_CONFIG.equals(descriptor.getUuid()) ? null
                    : subscribers.contains(device) ? BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    : BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE;
            respond(device, requestId, offset, value);
        }

        @Override
        public void onDescriptorWriteRequest(BluetoothDevice device, int requestId, BluetoothGattDescriptor descriptor,
                boolean preparedWrite, boolean responseNeeded, int offset, byte[] value) {
            boolean ours = CLIENT_CONFIG.equals(descriptor.getUuid())
                    && HEART_MEASUREMENT.equals(descriptor.getCharacteristic().getUuid());
            if (ours) {
                // Writing 01 00 asks for notifications; anything else turns them off.
                if (Arrays.equals(value, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)) subscribers.add(device);
                else subscribers.remove(device);
                onChange.run();
            }
            BluetoothGattServer s = server;
            if (responseNeeded && s != null) {
                s.sendResponse(device, requestId, ours ? BluetoothGatt.GATT_SUCCESS : BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED, offset, null);
            }
        }
    };

    private void respond(BluetoothDevice device, int requestId, int offset, byte[] value) {
        BluetoothGattServer s = server;
        if (s == null) return;
        if (value == null) {
            s.sendResponse(device, requestId, BluetoothGatt.GATT_READ_NOT_PERMITTED, offset, null);
        } else if (offset > value.length) {
            s.sendResponse(device, requestId, BluetoothGatt.GATT_INVALID_OFFSET, offset, null);
        } else {
            s.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, Arrays.copyOfRange(value, offset, value.length));
        }
    }
}
