package io.github.spacegoose02.dendrop.push;

import android.content.Context;
import io.github.spacegoose02.dendrop.MainActivity;
import io.github.spacegoose02.dendrop.call.IncomingCalls;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * What a wake-up does, whichever way it came (the app's own connection or a UnifiedPush app).
 * A wake-up is at most a kind: "message", "mention", "call" or "event", never what was said.
 */
final class Wakeups {

    private Wakeups() {}

    static void handle(Context context, String kind) {
        if ("call".equals(kind)) {
            IncomingCalls.ring(context);
        } else if ("event".equals(kind)) {
            if (!MainActivity.isInForeground()) Notifier.showEvent(context);
        } else if (!MainActivity.isInForeground()) {
            // The open app already shows new messages, so only notify when it's in the background.
            Notifier.showMessage(context, "mention".equals(kind));
        }
    }

    /** Reads {"type": "..."}, ignoring anything else in it. */
    static String kindOf(byte[] content) {
        return kindOf(new String(content, StandardCharsets.UTF_8));
    }

    static String kindOf(String json) {
        try {
            String type = new JSONObject(json).optString("type", "message");
            return type.isEmpty() ? "message" : type;
        } catch (Exception e) {
            return "message";
        }
    }
}
