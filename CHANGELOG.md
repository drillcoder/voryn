## [1.8.0](https://github.com/drillcoder/voryn/compare/v1.7.0...v1.8.0) (2026-12-22)

### Features

* **rpc:** read the latest block from all ready endpoints ([60fdfea](https://github.com/drillcoder/voryn/commit/60fdfea814b05604a7ed8e9c8d7733cf4f520d99))

## [1.7.0](https://github.com/drillcoder/voryn/compare/v1.6.1...v1.7.0) (2026-12-03)

### Features

* **reactions:** filter reaction streams in SQL with match conditions ([e7a25e0](https://github.com/drillcoder/voryn/commit/e7a25e07caed9fd82e5e258619691d28ee55107c))

## [1.6.1](https://github.com/drillcoder/voryn/compare/v1.6.0...v1.6.1) (2026-12-01)

### Bug Fixes

* use one delete order across services to avoid deadlocks ([553f186](https://github.com/drillcoder/voryn/commit/553f186afc1b308af6350e0b66f5a992bbe6eb2f))

## [1.6.0](https://github.com/drillcoder/voryn/compare/v1.5.1...v1.6.0) (2026-11-30)

### Features

* **postgres:** partition events and transactions by chain and block range ([16b8b01](https://github.com/drillcoder/voryn/commit/16b8b012dd5d347204394e45fd2ea42383fe86b0))
* **workers:** validate numeric worker options ([bbec47f](https://github.com/drillcoder/voryn/commit/bbec47ff7d3c93b8f40a6afc87e2658ad5c868f5))

## [1.5.1](https://github.com/drillcoder/voryn/compare/v1.5.0...v1.5.1) (2026-11-25)

### Bug Fixes

* **ethers:** ignore authorization lists when loading block transactions ([94ffc01](https://github.com/drillcoder/voryn/commit/94ffc013b38a08e64422e968d9a17870ba36fc61))

## [1.5.0](https://github.com/drillcoder/voryn/compare/v1.4.1...v1.5.0) (2026-11-14)

### Features

* **postgres:** prefix all tables and indexes with voryn_ ([a444b94](https://github.com/drillcoder/voryn/commit/a444b942d0d372732da7e1c82cccd1b386a536d1))

### Performance Improvements

* **postgres:** limit last fetched_at lookup to recent blocks ([d67b516](https://github.com/drillcoder/voryn/commit/d67b51693cad4e0d162f5b434ddc4c1ecbeff803))

## [1.4.1](https://github.com/drillcoder/voryn/compare/v1.4.0...v1.4.1) (2026-11-10)

### Bug Fixes

* **rpc:** fetch block logs by block hash ([5d5f9a4](https://github.com/drillcoder/voryn/commit/5d5f9a4cf29afc58d10f65638e641b8e49b8952e))

## [1.4.0](https://github.com/drillcoder/voryn/compare/v1.3.0...v1.4.0) (2026-10-13)

### Features

* **reactions:** add optional batch preparation with typed context ([db248c7](https://github.com/drillcoder/voryn/commit/db248c7dc7e80bc80c84b6d8fb5cdbdf5fcf5509))
* **reactions:** make filters optional ([8bf5fdb](https://github.com/drillcoder/voryn/commit/8bf5fdb5bd20146ec34e536515afdfe4266d5d72))

## [1.3.0](https://github.com/drillcoder/voryn/compare/v1.2.0...v1.3.0) (2026-10-11)

### Features

* **reactions:** add filtered transactional handlers ([e3080ef](https://github.com/drillcoder/voryn/commit/e3080efaecbce2084a12223741962888289278c0))
* **reactions:** warn on history gaps and coordinate retention ([49dd47f](https://github.com/drillcoder/voryn/commit/49dd47f1e0d94043e14c30de703e9eb7a0488b55))

### Bug Fixes

* **fetch:** correct retry attempt counting ([bfd9093](https://github.com/drillcoder/voryn/commit/bfd9093dc6ba074dd565617b967349c663ab7721))
* **workers:** clean up resources after factory failures ([26076e1](https://github.com/drillcoder/voryn/commit/26076e19bca8f3cf8c16466464a9ed9eba467571))

## [1.2.0](https://github.com/drillcoder/voryn/compare/v1.1.2...v1.2.0) (2026-09-30)

### Features

* add initial blocks and reaction worker destruction ([2bc1ff6](https://github.com/drillcoder/voryn/commit/2bc1ff6e3e3733bef79744e09ffbe7977a515960))

## [1.1.2](https://github.com/drillcoder/voryn/compare/v1.1.1...v1.1.2) (2026-09-30)

### Bug Fixes

* **lint:** replace incompatible import plugins for ESLint 10 ([aae11ee](https://github.com/drillcoder/voryn/commit/aae11ee9a1a47344a26a29fefaa2179fce33583d))

## [1.1.1](https://github.com/drillcoder/voryn/compare/v1.1.0...v1.1.1) (2026-09-22)

### Bug Fixes

* **release:** restore notes and backfill changelog ([75592f0](https://github.com/drillcoder/voryn/commit/75592f00b6dcb5b86f240c42c53faa82db04e057))

## [1.1.0](https://github.com/drillcoder/voryn/compare/v1.0.3...v1.1.0) (2026-09-22)

### Features

* integrate RPC endpoint pooling ([2c1c531](https://github.com/drillcoder/voryn/commit/2c1c53181de2fa9f83728d64a4d5c6edb82db6e1))
* move confirmations to reaction workers and handle reorgs ([cd44dd4](https://github.com/drillcoder/voryn/commit/cd44dd46533f9f5db716354a2c5bf47de7a43783))

## [1.0.3](https://github.com/drillcoder/voryn/compare/v1.0.2...v1.0.3) (2026-09-07)

### Bug Fixes

* **package:** declare Node.js 22 support ([a840203](https://github.com/drillcoder/voryn/commit/a8402030d8b372997dda7fe0e495171d55437d6b))
* **package:** validate TypeScript declarations ([8708d4c](https://github.com/drillcoder/voryn/commit/8708d4cb3aa70a3cbdcadede009e59e0028af8a5))

## [1.0.2](https://github.com/drillcoder/voryn/compare/v1.0.1...v1.0.2) (2026-09-02)

### Bug Fixes

* **reactions:** reduce tick log noise ([7d64495](https://github.com/drillcoder/voryn/commit/7d64495e520aaad8bc0ab3601fc5a6483b99dcb9))
* **release:** pin compatible changelog preset ([9b3d69d](https://github.com/drillcoder/voryn/commit/9b3d69d806ced93a4bd96656a17b8457cf06b292))

## [1.0.1](https://github.com/drillcoder/voryn/compare/v1.0.0...v1.0.1) (2026-08-09)

### Bug Fixes

* **tests:** remove redundant type assertions ([7b738d3](https://github.com/drillcoder/voryn/commit/7b738d3469dbd84c0e59487bedaf33359be477dc))

## [1.0.0](https://github.com/drillcoder/voryn/compare/v0.5.1...v1.0.0) (2026-08-08)

### ⚠ BREAKING CHANGES

* add RPC fallback providers

### Features

* add RPC fallback providers ([f46c2c9](https://github.com/drillcoder/voryn/commit/f46c2c9def29802c9de37a63946f34a459663c41))

## [0.5.1](https://github.com/drillcoder/voryn/compare/v0.5.0...v0.5.1) (2026-08-06)

### Bug Fixes

* **postgres:** keep and monitor singleton leader locks ([9b45b49](https://github.com/drillcoder/voryn/commit/9b45b496c94c5d26ce5b6f6212ed10472cd19017))

## [0.5.0](https://github.com/drillcoder/voryn/compare/v0.4.7...v0.5.0) (2026-08-03)

### Features

* **head:** add tick phase logging ([d63c00f](https://github.com/drillcoder/voryn/commit/d63c00f99b2fcaffaa433b4f1e9c8cbc98b87023))
* **head:** log cursor initialization requirement ([d40a69d](https://github.com/drillcoder/voryn/commit/d40a69d58c7e68e2e514a9e5975ec06aa0c0a150))
* **rpc:** add request timeouts and disable 429 retries ([23dbdb5](https://github.com/drillcoder/voryn/commit/23dbdb57eb2a97cd32c5e108c6f50d2ae8af4f87))
* **workers:** standardize tick lifecycle logs ([e5655f1](https://github.com/drillcoder/voryn/commit/e5655f105ab164368bad911305de64592fa713fb))

### Bug Fixes

* **examples:** use block range recovery method ([7c7fbca](https://github.com/drillcoder/voryn/commit/7c7fbca468bc3e1d3245b05e632158d222696f7f))

## [0.4.7](https://github.com/drillcoder/voryn/compare/v0.4.6...v0.4.7) (2026-07-27)

### Bug Fixes

* **workers:** prevent singleton shutdown deadlock ([ae0824e](https://github.com/drillcoder/voryn/commit/ae0824e3f489b03714f36804b54b28f889f6d652))

## [0.4.6](https://github.com/drillcoder/voryn/compare/v0.4.5...v0.4.6) (2026-06-10)

### Bug Fixes

* **metrics:** remove failed block details from prometheus ([5cf4097](https://github.com/drillcoder/voryn/commit/5cf4097fc6f03ed0cbdf249bc184913d6e71c5c3))
