package com.comapeo.core

import org.junit.Assert.assertTrue
import org.junit.Test

/** What [ControlFrame.parse] makes of each frame is covered by [ControlFrameFixturesTest]. */
class ControlFrameTest {

    @Test
    fun nonJsonDetailIsTruncated() {
        val long = "x".repeat(200)

        val detail = (ControlFrame.parse(long) as ControlFrame.Malformed).detail

        assertTrue("detail should be shorter than the raw input", detail.length < long.length)
    }
}
