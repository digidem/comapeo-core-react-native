package com.comapeo.core

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.os.Process
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import io.sentry.Sentry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * A process that marks itself and then kills itself, as the foreground
 * service does at teardown, must be reported as an intentional exit. The real
 * service cannot load its native libraries in this test APK, so
 * [SelfKillingService] stands in for it; marking, Android's exit record, the
 * collector and the metric it sends are all real.
 */
// Android records exit reasons from API 30.
@SdkSuppress(minSdkVersion = 30)
@RunWith(AndroidJUnit4::class)
class SelfKillExitTest {

    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val processName = "${context.packageName}:selfkill"

    @After
    fun tearDown() {
        Sentry.close()
        SentryFgsBridge.resetForTests()
    }

    @Test
    fun markedSelfKillIsReportedAsAnIntentionalExit() {
        val anchors = BackgroundAnchors.open(context)
        anchors.writeLastSeenMs(SentryTags.PROC_FGS, System.currentTimeMillis())
        File(context.cacheDir, "sentry").deleteRecursively()
        SentryFgsBridge.init(
            context,
            SentryConfig(dsn = "https://key@localhost/1", environment = "test", release = "0.0.0+test"),
            applicationUsageData = false,
        )
        val sent = SentEnvelopes()

        context.startService(Intent(context, SelfKillingService::class.java))
        // Android writes the exit record a little after the process dies.
        val deadline = System.currentTimeMillis() + 30_000
        while (sent.metrics().none { it.getString("name") == ExitReasonsCollector.METRIC_NAME }) {
            check(System.currentTimeMillis() < deadline) { "no exit metric was sent" }
            Thread.sleep(250)
            ExitReasonsCollector.collectAndReport(
                context = context,
                processName = processName,
                procKey = SentryTags.PROC_FGS,
                applicationUsageData = false,
                snapshot = AnchorSnapshot.from(anchors, SentryTags.PROC_FGS),
            )
        }

        val exit = sent.metrics().first { it.getString("name") == ExitReasonsCollector.METRIC_NAME }
        assertEquals("signaled", exit.attribute(SentryTags.EXIT_REASON))
        assertEquals("9", exit.attribute(SentryTags.EXIT_SIGNAL))
        assertEquals(true, exit.attribute(SentryTags.EXIT_INTENTIONAL))
        assertEquals("info", exit.attribute(SentryTags.EXIT_SEVERITY))
    }
}

class SelfKillingService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ExitReasonsCollector.markSelfKill(applicationContext)
        Process.killProcess(Process.myPid())
        return START_NOT_STICKY
    }
}
