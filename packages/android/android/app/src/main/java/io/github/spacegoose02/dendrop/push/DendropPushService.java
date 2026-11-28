package io.github.spacegoose02.dendrop.push;

import android.util.Log;
import androidx.annotation.NonNull;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.PushService;
import org.unifiedpush.android.connector.data.PublicKeySet;
import org.unifiedpush.android.connector.data.PushEndpoint;
import org.unifiedpush.android.connector.data.PushMessage;

/**
 * Gets pushes from a UnifiedPush distributor (for example ntfy), for people who chose one over
 * the app's built-in connection ({@link PushStreamService}).
 *
 * A push is only a wake-up: the most it carries is a kind ("message", "mention", "call" or "event"). The text of a
 * message never goes through the push service, so neither ntfy nor anyone between can read it.
 */
public class DendropPushService extends PushService {

    private static final String TAG = "DendropPush";

    @Override
    public void onNewEndpoint(@NonNull PushEndpoint endpoint, @NonNull String instance) {
        // Switched to the built-in connection: a late answer from the push app doesn't count.
        if (!PushRegistrar.MODE_UNIFIEDPUSH.equals(PushRegistrar.getMode(this))) return;
        PublicKeySet keys = endpoint.getPubKeySet();
        PushRegistrar.saveEndpoint(this, endpoint.getUrl(), keys == null ? null : keys.getPubKey(), keys == null ? null : keys.getAuth());
        PushRegistrar.sync(this);
    }

    @Override
    public void onMessage(@NonNull PushMessage message, @NonNull String instance) {
        Wakeups.handle(this, Wakeups.kindOf(message.getContent()));
    }

    @Override
    public void onRegistrationFailed(@NonNull FailedReason reason, @NonNull String instance) {
        Log.w(TAG, "Push registration failed: " + reason);
    }

    @Override
    public void onUnregistered(@NonNull String instance) {
        if (PushRegistrar.MODE_UNIFIEDPUSH.equals(PushRegistrar.getMode(this))) PushRegistrar.clearEndpoint(this);
    }
}
