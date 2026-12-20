package com.comapeo.core

import android.app.ActivityManager.RunningAppProcessInfo
import android.app.ApplicationExitInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unknown-int fallthrough for [ExitReasonTags] — newer API levels can add
 * reasons and we want `unknown:<int>` rather than a crash.
 */
class ExitReasonTagsTest {

    @Test
    fun decodeReasonFallsThroughToUnknownInt() {
        assertEquals("unknown:99", ExitReasonTags.decodeReason(99))
    }

    @Test
    fun decodeImportanceFallsThroughToUnknownInt() {
        assertEquals("unknown:7777", ExitReasonTags.decodeImportance(7777))
    }

    @Test
    fun oemKillerRequiresSigkillToForegroundProcess() {
        // The headline cohort: SIGKILL (9) + foreground or foreground-service.
        assertTrue(
            ExitReasonTags.isOemKillerSuspected(
                ApplicationExitInfo.REASON_SIGNALED,
                RunningAppProcessInfo.IMPORTANCE_FOREGROUND_SERVICE,
                9,
            ),
        )
        assertTrue(
            ExitReasonTags.isOemKillerSuspected(
                ApplicationExitInfo.REASON_SIGNALED,
                RunningAppProcessInfo.IMPORTANCE_FOREGROUND,
                9,
            ),
        )
        // Wrong signal: SIGTERM is a polite kill, not the OEM-killer signature.
        assertFalse(
            ExitReasonTags.isOemKillerSuspected(
                ApplicationExitInfo.REASON_SIGNALED,
                RunningAppProcessInfo.IMPORTANCE_FOREGROUND_SERVICE,
                15,
            ),
        )
        // Cached process SIGKILL is ordinary LMK behaviour.
        assertFalse(
            ExitReasonTags.isOemKillerSuspected(
                ApplicationExitInfo.REASON_SIGNALED,
                RunningAppProcessInfo.IMPORTANCE_CACHED,
                9,
            ),
        )
        // Non-signaled reasons never qualify.
        assertFalse(
            ExitReasonTags.isOemKillerSuspected(
                ApplicationExitInfo.REASON_LOW_MEMORY,
                RunningAppProcessInfo.IMPORTANCE_FOREGROUND_SERVICE,
                9,
            ),
        )
    }
}
