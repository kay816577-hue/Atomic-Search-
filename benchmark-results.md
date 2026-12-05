## Benchmark — 2026-12-05T13:11:57.075Z
- scale: **100,000** docs (fresh=true)
- hardware: 2× Intel(R) Xeon(R) Processor, 4.4GB RAM (free 1.8GB), linux/x64, node v24.23.0
- pg insert: **15820 rows/s** (100,000 rows / 6.3s)
- typesense import: **0 docs/s** (0 docs / 0.0s)
- search cold: p50=**2ms** p95=**6ms** p99=**22ms** mean=2.51ms max=26ms (n=200)
- search warm: p50=**2ms** p95=**5ms** p99=**26ms** mean=1.94ms (n=100)
- consistency: pg=0 typesense=0
## Benchmark — 2026-12-05T13:19:13.401Z
- scale: **100,000** docs (fresh=true)
- hardware: 2× Intel(R) Xeon(R) Processor, 4.4GB RAM (free 1.5GB), linux/x64, node v24.23.0
- pg insert: **8065 rows/s** (100,000 rows / 12.4s)
- typesense import: **2136 docs/s** (100,000 docs / 46.8s)
- search cold: p50=**83ms** p95=**162ms** p99=**270ms** mean=93.67ms max=295ms (n=200)
- search warm: p50=**78ms** p95=**185ms** p99=**236ms** mean=76.19ms (n=100)
- consistency: pg=100000 typesense=100000
