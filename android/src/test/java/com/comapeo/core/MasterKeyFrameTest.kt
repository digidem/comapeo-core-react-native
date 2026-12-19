package com.comapeo.core

import org.junit.Assert.assertNull
import org.junit.Test
import java.util.Base64

/** Which keys the check accepts is covered by [MasterKeyFixturesTest]. */
class MasterKeyFrameTest {

    @Test
    fun rejectsAnEmptyString() {
        assertNull(MasterKeyFrame.decode("") { Base64.getDecoder().decode(it) })
    }

    @Test
    fun returnsNullWhenTheDecoderThrows() {
        assertNull(
            MasterKeyFrame.decode(Base64.getEncoder().encodeToString(ByteArray(32))) {
                throw IllegalArgumentException("bad input")
            },
        )
    }
}
