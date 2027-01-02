# Benchmarking the backend's memory

On Android the backend runs in the `:ComapeoCore` service process, and when
the device is short of memory Android kills that process before the app the
user is looking at. The larger the process, the likelier the kill. This
document explains the memory figures the backend reports about itself, how to
compare two builds on a device before merging, and how to read the results.

## What to know first

- The figures come from `memorySnapshot()` in
  [`backend/lib/memory-snapshot.js`](../backend/lib/memory-snapshot.js).
- **Peak RSS is the headline number.** RSS (resident set size) is the memory
  the process holds in RAM. Android's low-memory killer in effect scores the
  process on it.
- The process figures exist on Android only. On iOS Node runs inside the app's
  process, so only the V8 heap figures are reported.
- `npm run bench:android` compares builds by cold-booting the integration app
  on one Android device. **Trust the difference between two builds, not the
  absolute figures**: emulator figures do not carry over to a phone, because
  V8 sizes its heap from the device's RAM.
- Each backend start writes one `[comapeo.memory] boot {…}` line to the log,
  3 s after `ready`, whether or not telemetry is on. The harness reads that
  line, so it needs no root access. The same snapshot is sent to Sentry as
  four gauges, then again every 60 s: see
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

## Comparing two builds

With two APKs (Android app packages):

```sh
npm run bench:android -- --ab /tmp/before.apk /tmp/after.apk \
    --rounds 3 --per-round 5
```

This cold-boots each build 15 times, switching which build goes first every
round, and prints a comparison. To measure one build at a time, run it twice
and compare the result files:

```sh
npm run bench:android -- --label before --iterations 10
# change something, rebuild
npm run bench:android -- --label after --iterations 10
npm run bench:report -- benchmark-results/before.json \
                        benchmark-results/after.json
```

- With no `--apk` or `--ab` the script first makes a Release build of
  `apps/integration`. `--skip-build` measures what is already installed.
  Never benchmark a debug build: its service starts about ten times slower.
- `--device <serial>` is required when more than one device is attached.
- `--duration <seconds>` is how long each boot is watched (default 20).
  `--abi` and `--out` set the build's ABI (CPU architecture, default
  `arm64-v8a`) and the results folder. `--help` lists everything.
- Results go to `benchmark-results/`, which git ignores: one JSON file per
  label, and each boot's raw log under `raw/<timestamp>/`.
- The report also gives the time from launch to `started` and to `ready`.

## Reading the comparison

```
metric                   baseline  candidate     delta       %        p
-----------------------------------------------------------------------
Peak RSS (MB)               274.4      261.0     -13.4    -4.9   <0.001
Anonymous RSS (MB)          103.3       92.5     -10.8   -10.5    0.029
V8 live heap (MB)            25.4       15.8      -9.6   -37.8   <0.001

per-round medians (peak RSS, MB):
round      baseline  candidate
1             274.2      261.2
2             274.4      261.0
3             275.1      261.1
```

- **Check the per-round table first.** A full run takes about twenty minutes
  and the load on your machine drifts in that time. If the builds separate the
  same way in every round, the difference is the build. If the rounds
  disagree, you measured the machine.
- Figures are medians, because one stalled boot drags a mean.
- `p` is a two-sided Mann-Whitney U test over the individual boots. It says
  whether these boots differ, not whether the result holds on other hardware.

## Traps

- **RSS at the sample has two modes.** A block of about 24 MB has either been
  released by then or not, and it varies from boot to boot. Peak RSS does not
  have this problem. If you need the settled figure, take enough boots to see
  both modes in each build and compare like with like.
- **Without root, boots are warm-cache.** The script wipes the V8 compile
  cache before each boot so that one build does not use a cache the other
  wrote, but it can only do that after `adb root` (emulators and userdebug
  builds). Otherwise it prints a warning. The memory figures are still valid;
  treat the timings with suspicion, above all just after swapping APKs.
- **The warm-up boot before each block is discarded**, so a block of five
  takes six boots.
- **Virtual size (`VmSize`) is not a footprint**, so the report leaves it out.
  A V8 built with pointer compression reserves 4 GB of address space that
  never becomes resident.
