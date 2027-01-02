package com.comapeo.core

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class SentryOutboxWipeTest {

    @Test
    fun wipesTheMainAndServiceCaches() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val dirs = listOf("sentry", "sentry-fgs").map { File(context.cacheDir, it) }
        for (dir in dirs) {
            File(dir, "dsn-hash/outbox").mkdirs()
            File(dir, "dsn-hash/a.envelope").writeText("payload")
        }

        ComapeoPrefs.wipeSentryOutbox(context)

        for (dir in dirs) assertFalse("${dir.name} should be gone", dir.exists())

        // Nothing left to delete: must not throw.
        ComapeoPrefs.wipeSentryOutbox(context)
    }
}
