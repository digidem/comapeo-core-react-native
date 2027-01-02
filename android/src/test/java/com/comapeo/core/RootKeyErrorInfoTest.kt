package com.comapeo.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The phase `NodeJSService` reports for a failed root key load. The one
 * [NodeJSService.ErrorInfo] feeds the state, the `error-native` frame and the
 * Sentry tag.
 */
class RootKeyErrorInfoTest {

    @Test
    fun missingKeyWithBackendDataHasItsOwnPhase() {
        val error = RootKeyMissingException()

        assertEquals(
            NodeJSService.ErrorInfo("rootkey-missing", error.message!!),
            rootKeyErrorInfo(error),
        )
    }

    @Test
    fun otherFailuresKeepTheRootkeyPhase() {
        assertEquals(
            NodeJSService.ErrorInfo("rootkey", "envelope corrupt"),
            rootKeyErrorInfo(RootKeyException("envelope corrupt")),
        )
        assertEquals(
            NodeJSService.ErrorInfo("rootkey", "IllegalStateException"),
            rootKeyErrorInfo(IllegalStateException()),
        )
    }
}
