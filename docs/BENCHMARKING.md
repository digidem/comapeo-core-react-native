# Benchmarking the backend's memory

On Android the backend runs in the `:ComapeoCore` service process, and when
the device is short of memory Android kills that process before the app the
user is looking at. The larger the process, the likelier the kill. This
document explains the memory figures the backend reports about itself and how
to read them.

## What to know first

- The figures come from `memorySnapshot()` in
  [`backend/lib/memory-snapshot.js`](../backend/lib/memory-snapshot.js).
- **Peak RSS is the headline number.** RSS (resident set size) is the memory
  the process holds in RAM. Android's low-memory killer in effect scores the
  process on it.
- The process figures exist on Android only. On iOS Node runs inside the app's
  process, so only the V8 heap figures are reported.
- Each backend start writes one `[comapeo.memory] boot {…}` line to the log,
  3 s after `ready`, whether or not telemetry is on. The same snapshot is sent
  to Sentry as four gauges, then again every 60 s: see
  [SENTRY.md](./SENTRY.md#backend-memory-gauges).

## What is measured

| Field | Source | Meaning |
|---|---|---|
| `process.peakRssBytes` | `VmHWM` | Highest RSS since the process started. It only rises, so one read after boot captures the boot peak. |
| `process.rssBytes` | `VmRSS` | RSS now. |
| `process.anonBytes` | `RssAnon` | The part of RSS the process allocated itself: the JS heap, buffers, native allocations. |
| `process.fileBytes` | `RssFile` | The part of RSS mapped from files, mostly `libnode.so` (about 46 MB). |
| `process.swapBytes` | `VmSwap` | Memory swapped out. |
| `heap.usedBytes` | V8 `used_heap_size` | Live JS objects. |
| `heap.physicalBytes` | V8 `total_physical_size` | Heap memory V8 has committed and touched. |
| `heap.limitBytes` | V8 `heap_size_limit` | The heap ceiling. |
| `runtime` | `process.versions.mobile` | The nodejs-mobile revision that was measured. |

The `process` fields are read from `/proc/self/status` and are `null` where
that file does not exist. Sentry gets four of these as gauges:
`process.peakRssBytes`, `process.rssBytes`, `heap.usedBytes` and
`heap.physicalBytes`. The log line carries all of them, and `heap.totalBytes`
and `heap.externalBytes` as well.

## Reading the numbers

- A change to the JavaScript moves anonymous memory only. File-backed memory
  stays put, so a small percentage change in total RSS is a larger one in the
  part you can affect.
- Compare `heap.usedBytes` and `heap.physicalBytes` together. A change to how
  V8 is built can shrink the first and leave the second, which is the one that
  follows anonymous RSS.
- `heap.limitBytes` is a control. If it differs between two builds, V8 has
  sized its heap differently and the other heap figures are not like for like.
- A snapshot costs about 28 µs (a small file read and `v8.getHeapStatistics()`),
  so taking one needs no guard.
