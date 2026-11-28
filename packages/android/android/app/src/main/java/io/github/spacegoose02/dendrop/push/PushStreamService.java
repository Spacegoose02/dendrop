package io.github.spacegoose02.dendrop.push;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import android.webkit.CookieManager;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import io.github.spacegoose02.dendrop.R;
import io.github.spacegoose02.dendrop.ServerSettings;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * Built-in notifications: keeps one quiet connection open to the Dendrop server
 * (GET /api/push/stream, Server-Sent Events), so messages and calls arrive with no Google
 * services and no other app to install.
 *
 * Android only lets an app keep a connection like this while it shows a notification, so there's
 * a silent "Connected to your server" one (on its own channel, which people can hide). The
 * server sends a keep-alive every 50 seconds; a dead connection is noticed after 150 seconds of
 * silence, or at once when the phone changes network, and reconnects with a growing delay.
 *
 * Each event is the same content-free wake-up any other push is: {"type": "message"} and so on.
 */
public class PushStreamService extends Service {

    private static final String TAG = "DendropStream";
    private static final int ID_CONNECTION = 6;
    /** Three missed keep-alives (the server sends one every 50 seconds) and the connection is dead. */
    private static final int READ_TIMEOUT_MS = 150_000;
    private static final long MIN_BACKOFF_MS = 2_000;
    private static final long MAX_BACKOFF_MS = 5 * 60_000;
    /** Signed out, or the server is too old: look again now and then, or when the app opens. */
    private static final long IDLE_RETRY_MS = 30 * 60_000;

    @Nullable
    private static volatile PushStreamService running;
    private static volatile boolean connected = false;

    private final Object waiter = new Object();
    private volatile boolean stopping = false;
    @Nullable
    private Thread worker;
    @Nullable
    private volatile HttpURLConnection current;
    @Nullable
    private ConnectivityManager.NetworkCallback networkCallback;
    @Nullable
    private volatile Network lastNetwork;

    /** True when the phone should keep the connection: built-in notifications on, and a server chosen. */
    public static boolean shouldRun(Context context) {
        return (
            PushRegistrar.isEnabled(context) &&
            PushRegistrar.MODE_BUILTIN.equals(PushRegistrar.getMode(context)) &&
            ServerSettings.getServerUrl(context) != null
        );
    }

    /** Starts the connection if it should run. Safe to call often. */
    public static void start(Context context) {
        if (!shouldRun(context)) return;
        try {
            ContextCompat.startForegroundService(context, new Intent(context, PushStreamService.class));
        } catch (RuntimeException e) {
            // Android 12+ refuses from the background unless the app may ignore battery optimizations.
            Log.i(TAG, "Couldn't start the notification connection", e);
        }
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, PushStreamService.class));
        connected = false;
    }

    /** The server address or sign-in changed: connect again now. */
    public static void reconnect() {
        PushStreamService s = running;
        if (s != null) s.dropConnection();
        nudge();
    }

    /** Stops waiting and tries again at once (for example right after signing in). */
    public static void nudge() {
        PushStreamService s = running;
        if (s == null) return;
        synchronized (s.waiter) {
            s.waiter.notifyAll();
        }
    }

    public static boolean isConnected() {
        return connected && running != null;
    }

    /** Whether Android lets the app keep its connection while the phone sleeps. */
    public static boolean isBatteryUnrestricted(Context context) {
        PowerManager pm = context.getSystemService(PowerManager.class);
        return pm != null && pm.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    /** Asks Android to let the connection run while the phone sleeps (one tap: Allow). */
    public static Intent batteryIntent(Context context) {
        return new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + context.getPackageName()));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = this;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notifier.createChannels(this);
        int type = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING : 0;
        try {
            ServiceCompat.startForeground(this, ID_CONNECTION, notification(), type);
        } catch (RuntimeException e) {
            Log.w(TAG, "Android didn't allow the notification connection", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!shouldRun(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (worker == null) {
            stopping = false;
            worker = new Thread(this::loop, "dendrop-push-stream");
            worker.start();
            watchNetwork();
        } else {
            nudge();
        }
        // Android restarts it after it's killed for memory.
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopping = true;
        connected = false;
        running = null;
        dropConnection();
        synchronized (waiter) {
            waiter.notifyAll();
        }
        if (networkCallback != null) {
            try {
                getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback);
            } catch (RuntimeException ignored) {
                // Already gone.
            }
            networkCallback = null;
        }
        worker = null;
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private Notification notification() {
        // Tapping it opens Android's settings for this channel, where it can be hidden.
        Intent settings = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
            .putExtra(Settings.EXTRA_CHANNEL_ID, Notifier.CHANNEL_CONNECTION)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent tap = PendingIntent.getActivity(this, ID_CONNECTION, settings, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, Notifier.CHANNEL_CONNECTION)
            .setSmallIcon(R.drawable.ic_stat_dendrop)
            .setColor(getColor(R.color.dd_accent))
            .setContentTitle(getString(R.string.notify_connection_title))
            .setContentText(getString(R.string.notify_connection_text))
            .setStyle(new NotificationCompat.BigTextStyle().bigText(getString(R.string.notify_connection_text)))
            .setContentIntent(tap)
            .setOngoing(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
            .build();
    }

    /** A new network (Wi-Fi to mobile data, say) leaves the old connection dead: reconnect at once. */
    private void watchNetwork() {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                Network before = lastNetwork;
                lastNetwork = network;
                if (before != null && !before.equals(network)) dropConnection();
                nudge();
            }

            @Override
            public void onLost(Network network) {
                if (network.equals(lastNetwork)) dropConnection();
            }
        };
        try {
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (RuntimeException e) {
            networkCallback = null;
        }
    }

    private void dropConnection() {
        HttpURLConnection c = current;
        if (c != null) c.disconnect();
    }

    private void loop() {
        long backoff = MIN_BACKOFF_MS;
        while (!stopping) {
            if (!shouldRun(this)) {
                stopSelf();
                return;
            }
            PushRegistrar.useBuiltinEndpoint(this);
            if (!PushRegistrar.isSynced(this)) {
                String status = PushRegistrar.syncNow(this);
                if (PushRegistrar.STATUS_SIGNED_OUT.equals(status) || PushRegistrar.STATUS_SERVER_UNSUPPORTED.equals(status)) {
                    sleep(IDLE_RETRY_MS);
                    continue;
                }
                if (!PushRegistrar.STATUS_SYNCED.equals(status)) {
                    sleep(backoff);
                    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
                    continue;
                }
            }
            long started = System.currentTimeMillis();
            int code = listen();
            connected = false;
            if (stopping) return;
            if (code == 401) {
                PushRegistrar.setStatus(this, PushRegistrar.STATUS_SIGNED_OUT);
                PushRegistrar.markNotSynced(this);
                sleep(IDLE_RETRY_MS);
                continue;
            }
            if (code == 404) {
                // The server forgot this phone (or it signed in as someone else): sign up again.
                PushRegistrar.markNotSynced(this);
            }
            // A connection that stayed up a while was fine; start the delays over.
            if (code == 200 && System.currentTimeMillis() - started > 60_000) backoff = MIN_BACKOFF_MS;
            sleep(backoff);
            backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
    }

    /** One connection, read until it ends. Returns its HTTP status, or 0 when it couldn't connect. */
    private int listen() {
        String server = ServerSettings.getServerUrl(this);
        if (server == null) return 0;
        HttpURLConnection conn = null;
        try {
            String cookie = CookieManager.getInstance().getCookie(server);
            if (cookie == null || cookie.isEmpty()) return 401;
            URL url = new URL(server + "/api/push/stream?device=" + PushRegistrar.deviceId(this));
            conn = (HttpURLConnection) url.openConnection();
            current = conn;
            conn.setConnectTimeout(20_000);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Accept", "text/event-stream");
            conn.setRequestProperty("Cookie", cookie);
            conn.setUseCaches(false);
            int code = conn.getResponseCode();
            if (code != 200) return code;
            keepCookies(server, conn);
            connected = true;
            try (BufferedReader in = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while (!stopping && (line = in.readLine()) != null) {
                    if (line.startsWith("data:")) onWakeup(Wakeups.kindOf(line.substring(5).trim()));
                }
            }
            return 200;
        } catch (Exception e) {
            // Timed out, network gone, server restarting, or dropped on purpose.
            return connected ? 200 : 0;
        } finally {
            connected = false;
            current = null;
            if (conn != null) conn.disconnect();
        }
    }

    private void onWakeup(String kind) {
        // The network woke the phone; keep it awake long enough to ring or show the notification.
        PowerManager pm = getSystemService(PowerManager.class);
        PowerManager.WakeLock lock = pm == null ? null : pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dendrop:wakeup");
        if (lock != null) lock.acquire(15_000);
        try {
            Wakeups.handle(this, kind);
        } catch (RuntimeException e) {
            Log.w(TAG, "Couldn't show the notification", e);
        }
    }

    /** The server keeps the session going while the phone listens; hand renewed cookies to the WebView. */
    private static void keepCookies(String server, HttpURLConnection conn) {
        Map<String, List<String>> headers = conn.getHeaderFields();
        if (headers == null) return;
        for (Map.Entry<String, List<String>> h : headers.entrySet()) {
            if (h.getKey() == null || !h.getKey().equalsIgnoreCase("Set-Cookie")) continue;
            CookieManager cm = CookieManager.getInstance();
            for (String c : h.getValue()) cm.setCookie(server, c);
            cm.flush();
        }
    }

    private void sleep(long ms) {
        synchronized (waiter) {
            if (stopping) return;
            try {
                waiter.wait(ms);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }
}
