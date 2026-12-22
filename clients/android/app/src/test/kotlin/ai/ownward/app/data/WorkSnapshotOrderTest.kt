package ai.ownward.app.data

import ai.ownward.app.data.WorkSnapshotOrder.Result.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/** 与 iOS WorkSnapshotOrderTests 使用同一张交错响应表。 */
class WorkSnapshotOrderTest {
    private fun frame(id: String? = null, revision: Long? = null) =
        WorkItemsPayload(generatedAt = "same-clock", instanceId = id, revision = revision)

    @Test fun concurrentPullsAndPushes() {
        val order = WorkSnapshotOrder()
        val slow = order.beginRequest()
        assertEquals(APPLY, order.receive(frame("a", 43)))
        assertFalse(order.isCurrent(slow))
        assertEquals(IGNORE, order.receive(frame("a", 42), slow))
        val lateFailure = order.beginRequest()
        assertEquals(CONFIRMED, order.receive(frame("a", 43)))
        assertFalse(order.isCurrent(lateFailure))
        val newer = order.beginRequest()
        assertEquals(APPLY, order.receive(frame("a", 44)))
        assertEquals(APPLY, order.receive(frame("a", 45), newer))
        assertEquals(IGNORE, order.receive(frame("a", 44)))
        val cached = order.beginRequest()
        assertEquals(UNCHANGED, order.receive(frame("a", 45), cached))
    }

    @Test fun earlyResponseDoesNotInvalidateLaterRestart() {
        for (polling in listOf(false, true)) {
            val order = WorkSnapshotOrder(polling = polling)
            assertEquals(APPLY, order.receive(frame("a", 1), order.beginRequest()))
            val early = order.beginRequest()
            val latest = order.beginRequest()
            assertEquals(APPLY, order.receive(frame("a", 2), early))
            assertEquals(true, order.isCurrent(latest))
            assertEquals(APPLY, order.receive(frame("b", 1), latest))
            assertEquals(IGNORE, order.receive(frame("a", 3)))
        }
    }

    @Test fun reconnectRestartAndSwitchAccount() {
        val order = WorkSnapshotOrder()
        assertEquals(APPLY, order.receive(frame("a", 5_000_000_000)))
        val old = order.beginRequest()
        assertEquals(IGNORE, order.receive(frame("a", 1)))
        assertEquals(APPLY, order.receive(frame("b", 1)))
        assertEquals(IGNORE, order.receive(frame("a", 5_000_000_001), old))
        assertEquals(IGNORE, order.receive(frame("a", 5_000_000_002)))
        assertEquals(IGNORE, order.receive(frame("c", 1), old))
        val fresh = order.beginRequest()
        assertEquals(APPLY, order.receive(frame("c", 1), fresh))
        assertEquals(IGNORE, order.receive(frame("b", 8)))
        assertEquals(APPLY, WorkSnapshotOrder().receive(frame("a", 1)))
    }

    @Test fun firstValidFrameReanchorsOnlyAfterReconnect() {
        val order = WorkSnapshotOrder()
        val old = order.beginStream()
        val http = order.beginRequest()
        assertEquals(APPLY, order.receive(frame("b", 1), http))
        assertEquals(APPLY, order.receive(frame("a", 99), stream = old))
        val late = order.beginRequest()
        val fresh = order.beginStream()
        assertEquals(IGNORE, order.receive(frame("bad"), stream = fresh))
        assertEquals(APPLY, order.receive(frame("b", 2), stream = fresh))
        assertEquals(IGNORE, order.receive(frame("b", 30), late))
        assertEquals(IGNORE, order.receive(frame("b", 31), stream = old))
        assertEquals(IGNORE, order.receive(frame("a", 100), stream = fresh))
        val again = order.beginStream()
        assertEquals(IGNORE, order.receive(frame("b", 1), stream = again))
        assertEquals(IGNORE, order.receive(frame(), stream = again))
        val rollback = order.beginStream()
        assertEquals(APPLY, order.receive(frame(), stream = rollback))
        assertEquals(IGNORE, order.receive(frame("b", 32), stream = again))
        assertEquals(APPLY, order.receive(frame(), order.beginRequest()))
    }

    @Test fun pollingOnlyDowngradesOnLatestCompleteLegacyResponse() {
        val order = WorkSnapshotOrder(polling = true)
        assertEquals(APPLY, order.receive(frame("a", 12), order.beginRequest()))
        val old = order.beginRequest()
        val current = order.beginRequest()
        assertEquals(IGNORE, order.receive(frame(), old))
        assertEquals(IGNORE, order.receive(frame("b"), current))
        assertEquals(APPLY, order.receive(frame(), order.beginRequest()))
        assertEquals(IGNORE, order.receive(frame("a", 13), old))
        assertEquals(APPLY, order.receive(frame(), order.beginRequest()))
        assertEquals(APPLY, order.receive(frame("b", 1), order.beginRequest()))
        assertEquals(IGNORE, order.receive(frame("a", 14), order.beginRequest()))
    }

    @Test fun legacyAndPartialVersions() {
        val legacy = AppJson.decodeFromString<WorkItemsPayload>("""{"items":[]}""")
        assertNull(legacy.instanceId)
        assertNull(legacy.revision)
        val order = WorkSnapshotOrder()
        val a = order.beginRequest()
        val b = order.beginRequest()
        assertEquals(IGNORE, order.receive(legacy, a))
        assertEquals(APPLY, order.receive(legacy, b))
        val c = order.beginRequest()
        assertEquals(APPLY, order.receive(legacy))
        assertEquals(IGNORE, order.receive(legacy, c))
        assertEquals(IGNORE, order.receive(frame("a")))
        assertEquals(IGNORE, order.receive(frame(null, 1)))
        assertEquals(IGNORE, order.receive(frame("a", 0)))
        assertEquals(IGNORE, order.receive(frame(" ", 1)))
        assertEquals(APPLY, order.receive(frame("a", 1)))
        assertEquals(IGNORE, order.receive(legacy))
        val d = order.beginRequest()
        assertEquals(IGNORE, order.receive(legacy, d))
    }
}
