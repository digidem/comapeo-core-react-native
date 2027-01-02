package com.comapeo.core

import android.content.Context
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.xmlpull.v1.XmlPullParser

/**
 * The module's backup rules as an app that merges its manifest sees them: the
 * app's `<application>` points at the module's two rules files, and every
 * section of each excludes the key files and every directory the backend
 * writes under `filesDir`. The directory names are fixed in
 * `backend/lib/create-comapeo.js` and `NodeJSService.kt`.
 */
@RunWith(AndroidJUnit4::class)
class BackupRulesTest {

    private companion object {
        const val ANDROID_NS = "http://schemas.android.com/apk/res/android"
    }

    private lateinit var context: Context

    private val expected = setOf(
        "sharedpref:${RootKeyStore.PREFS_NAME}.xml",
        "sharedpref:${LegacyRootKeyDecoder.SECURE_STORE_PREFS_NAME}.xml",
        "file:${RootKeyStore.DB_DIR_NAME}",
        "file:core-storage",
        "file:maps",
        "file:$NODEJS_PROJECT_DIRNAME",
    )

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
    }

    @Test
    fun dataExtractionRulesExcludeKeysAndBackendData() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        assertEquals(
            R.xml.comapeo_data_extraction_rules,
            applicationAttribute("dataExtractionRules"),
        )
        val sections = parseExcludes(R.xml.comapeo_data_extraction_rules)
        assertEquals(setOf("cloud-backup", "device-transfer"), sections.keys)
        sections.forEach { (section, rules) -> assertRules(section, rules) }
    }

    @Test
    fun fullBackupContentExcludesKeysAndBackendData() {
        assertEquals(R.xml.comapeo_backup_rules, applicationAttribute("fullBackupContent"))
        val sections = parseExcludes(R.xml.comapeo_backup_rules)
        assertEquals(setOf("full-backup-content"), sections.keys)
        assertRules("full-backup-content", sections.getValue("full-backup-content"))
    }

    // ApplicationInfo hides both fields, so read the installed (merged) manifest.
    private fun applicationAttribute(name: String): Int {
        val parser = context.assets.openXmlResourceParser("AndroidManifest.xml")
        try {
            var event = parser.eventType
            while (event != XmlPullParser.END_DOCUMENT) {
                if (event == XmlPullParser.START_TAG && parser.name == "application") {
                    return parser.getAttributeResourceValue(ANDROID_NS, name, 0)
                }
                event = parser.next()
            }
        } finally {
            parser.close()
        }
        throw AssertionError("no <application> in the merged manifest")
    }

    private fun assertRules(section: String, rules: Rules) {
        assertEquals("excludes in <$section>", expected, rules.excludes)
        // An <include> would switch the section from "everything but" to "only".
        assertTrue("<$section> must have no <include>", rules.includes.isEmpty())
    }

    private class Rules {
        val excludes = mutableSetOf<String>()
        val includes = mutableSetOf<String>()
    }

    private fun parseExcludes(resId: Int): Map<String, Rules> {
        val sections = mutableMapOf<String, Rules>()
        val parser = context.resources.getXml(resId)
        try {
            var section: String? = null
            var event = parser.eventType
            while (event != XmlPullParser.END_DOCUMENT) {
                if (event == XmlPullParser.START_TAG) {
                    when (val tag = parser.name) {
                        "full-backup-content", "cloud-backup", "device-transfer" -> {
                            section = tag
                            sections[tag] = Rules()
                        }
                        "exclude", "include" -> {
                            val rule = parser.getAttributeValue(null, "domain") + ":" +
                                parser.getAttributeValue(null, "path")
                            val rules = sections.getValue(section!!)
                            (if (tag == "exclude") rules.excludes else rules.includes).add(rule)
                        }
                    }
                }
                event = parser.next()
            }
        } finally {
            parser.close()
        }
        return sections
    }
}
