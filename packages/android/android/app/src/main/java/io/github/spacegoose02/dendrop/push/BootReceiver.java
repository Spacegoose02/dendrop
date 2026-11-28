package io.github.spacegoose02.dendrop.push;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Starts the built-in notification connection again after a restart or an app update. */
public class BootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            PushStreamService.start(context);
        }
    }
}
