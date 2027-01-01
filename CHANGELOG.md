## [0.24.4](https://github.com/goldcaddy77/cronfish/compare/v0.24.3...v0.24.4) (2027-01-01)


### Bug Fixes

* **cli:** sync leaves log pruning to a live daemon (POS-3471) ([#51](https://github.com/goldcaddy77/cronfish/issues/51)) ([a4263cb](https://github.com/goldcaddy77/cronfish/commit/a4263cb7552d63ef6c4151ce570fbed6680a6fb2))

## [0.24.3](https://github.com/goldcaddy77/cronfish/compare/v0.24.2...v0.24.3) (2026-12-31)


### Bug Fixes

* **runner:** a job left running by a stopped runner stays under the sweep (POS-3306) ([#49](https://github.com/goldcaddy77/cronfish/issues/49)) ([0ad6663](https://github.com/goldcaddy77/cronfish/commit/0ad6663548eb418c843cfbd3ac8cbdaaaee22436))

## [0.24.2](https://github.com/goldcaddy77/cronfish/compare/v0.24.1...v0.24.2) (2026-12-31)


### Bug Fixes

* **daemon:** keep runs alive and timed out across a daemon restart (POS-2746) ([#48](https://github.com/goldcaddy77/cronfish/issues/48)) ([931b5c6](https://github.com/goldcaddy77/cronfish/commit/931b5c6a629634f37d27de0e7f559ba7b962d937))

## [0.24.1](https://github.com/goldcaddy77/cronfish/compare/v0.24.0...v0.24.1) (2026-12-30)


### Bug Fixes

* **cli:** read daemon status from the configured store, not a local SQLite file ([#27](https://github.com/goldcaddy77/cronfish/issues/27)) ([fd56302](https://github.com/goldcaddy77/cronfish/commit/fd5630233ef043cfa9f5bf094a775b1f7b12f0b6))

# [0.24.0](https://github.com/goldcaddy77/cronfish/compare/v0.23.0...v0.24.0) (2026-12-22)


### Bug Fixes

* **alerts:** only scheduled runs count as the previous run for recovery (POS-555) ([734e835](https://github.com/goldcaddy77/cronfish/commit/734e835101175ff244954c746d0402d92c576427))
* **daemon:** beat the heartbeat first and run housekeeping off the tick ([#40](https://github.com/goldcaddy77/cronfish/issues/40)) ([17a5855](https://github.com/goldcaddy77/cronfish/commit/17a585559d25772d34954cc265f80b780d7e4101))
* **daemon:** reconcile runs orphaned by a daemon restart on boot (POS-953) ([#44](https://github.com/goldcaddy77/cronfish/issues/44)) ([cfd09ab](https://github.com/goldcaddy77/cronfish/commit/cfd09ab48d49131967a1d9919b9ef70e47236fc9))
* **runner:** keep the concurrency lock held while a killed runner's job still runs (POS-1566) ([#47](https://github.com/goldcaddy77/cronfish/issues/47)) ([9629b0d](https://github.com/goldcaddy77/cronfish/commit/9629b0d59f0bf6b5060b750452e0c7e023cf1921))
* **runner:** one Postgres connection per job run (POS-1677) ([#45](https://github.com/goldcaddy77/cronfish/issues/45)) ([f28b4ac](https://github.com/goldcaddy77/cronfish/commit/f28b4ac0164db6c720dc2bd0b7ac14a68f144cd6))
* **store:** cap the Postgres pool at 2 connections with a 20s idle timeout (POS-1166) ([#42](https://github.com/goldcaddy77/cronfish/issues/42)) ([5ae1adc](https://github.com/goldcaddy77/cronfish/commit/5ae1adcbfcc555f107081bdb6c066a15eced7f4d))


### Features

* **models:** send subconscious/* models through Broker (POS-2311) ([#46](https://github.com/goldcaddy77/cronfish/issues/46)) ([78cd9f1](https://github.com/goldcaddy77/cronfish/commit/78cd9f13450a85478f5dbd1a152f66848ec0a424))
* **runner:** record a clean exit that reports ok:false as a failed run ([#43](https://github.com/goldcaddy77/cronfish/issues/43)) ([dfe7738](https://github.com/goldcaddy77/cronfish/commit/dfe77388ce56dbda064c9610325559a30a82fbb7))

# [0.24.0](https://github.com/goldcaddy77/cronfish/compare/v0.23.0...v0.24.0) (2026-12-22)


### Bug Fixes

* **alerts:** only scheduled runs count as the previous run for recovery (POS-555) ([734e835](https://github.com/goldcaddy77/cronfish/commit/734e835101175ff244954c746d0402d92c576427))
* **daemon:** beat the heartbeat first and run housekeeping off the tick ([#40](https://github.com/goldcaddy77/cronfish/issues/40)) ([17a5855](https://github.com/goldcaddy77/cronfish/commit/17a585559d25772d34954cc265f80b780d7e4101))
* **daemon:** reconcile runs orphaned by a daemon restart on boot (POS-953) ([#44](https://github.com/goldcaddy77/cronfish/issues/44)) ([cfd09ab](https://github.com/goldcaddy77/cronfish/commit/cfd09ab48d49131967a1d9919b9ef70e47236fc9))
* **runner:** keep the concurrency lock held while a killed runner's job still runs (POS-1566) ([#47](https://github.com/goldcaddy77/cronfish/issues/47)) ([9629b0d](https://github.com/goldcaddy77/cronfish/commit/9629b0d59f0bf6b5060b750452e0c7e023cf1921))
* **runner:** one Postgres connection per job run (POS-1677) ([#45](https://github.com/goldcaddy77/cronfish/issues/45)) ([f28b4ac](https://github.com/goldcaddy77/cronfish/commit/f28b4ac0164db6c720dc2bd0b7ac14a68f144cd6))
* **store:** cap the Postgres pool at 2 connections with a 20s idle timeout (POS-1166) ([#42](https://github.com/goldcaddy77/cronfish/issues/42)) ([5ae1adc](https://github.com/goldcaddy77/cronfish/commit/5ae1adcbfcc555f107081bdb6c066a15eced7f4d))


### Features

* **models:** send subconscious/* models through Broker (POS-2311) ([#46](https://github.com/goldcaddy77/cronfish/issues/46)) ([78cd9f1](https://github.com/goldcaddy77/cronfish/commit/78cd9f13450a85478f5dbd1a152f66848ec0a424))
* **runner:** record a clean exit that reports ok:false as a failed run ([#43](https://github.com/goldcaddy77/cronfish/issues/43)) ([dfe7738](https://github.com/goldcaddy77/cronfish/commit/dfe77388ce56dbda064c9610325559a30a82fbb7))

# [0.24.0](https://github.com/goldcaddy77/cronfish/compare/v0.23.0...v0.24.0) (2026-12-22)


### Bug Fixes

* **alerts:** only scheduled runs count as the previous run for recovery (POS-555) ([734e835](https://github.com/goldcaddy77/cronfish/commit/734e835101175ff244954c746d0402d92c576427))
* **daemon:** beat the heartbeat first and run housekeeping off the tick ([#40](https://github.com/goldcaddy77/cronfish/issues/40)) ([17a5855](https://github.com/goldcaddy77/cronfish/commit/17a585559d25772d34954cc265f80b780d7e4101))
* **daemon:** reconcile runs orphaned by a daemon restart on boot (POS-953) ([#44](https://github.com/goldcaddy77/cronfish/issues/44)) ([cfd09ab](https://github.com/goldcaddy77/cronfish/commit/cfd09ab48d49131967a1d9919b9ef70e47236fc9))
* **runner:** keep the concurrency lock held while a killed runner's job still runs (POS-1566) ([#47](https://github.com/goldcaddy77/cronfish/issues/47)) ([9629b0d](https://github.com/goldcaddy77/cronfish/commit/9629b0d59f0bf6b5060b750452e0c7e023cf1921))
* **runner:** one Postgres connection per job run (POS-1677) ([#45](https://github.com/goldcaddy77/cronfish/issues/45)) ([f28b4ac](https://github.com/goldcaddy77/cronfish/commit/f28b4ac0164db6c720dc2bd0b7ac14a68f144cd6))
* **store:** cap the Postgres pool at 2 connections with a 20s idle timeout (POS-1166) ([#42](https://github.com/goldcaddy77/cronfish/issues/42)) ([5ae1adc](https://github.com/goldcaddy77/cronfish/commit/5ae1adcbfcc555f107081bdb6c066a15eced7f4d))


### Features

* **models:** send subconscious/* models through Broker (POS-2311) ([#46](https://github.com/goldcaddy77/cronfish/issues/46)) ([78cd9f1](https://github.com/goldcaddy77/cronfish/commit/78cd9f13450a85478f5dbd1a152f66848ec0a424))
* **runner:** record a clean exit that reports ok:false as a failed run ([#43](https://github.com/goldcaddy77/cronfish/issues/43)) ([dfe7738](https://github.com/goldcaddy77/cronfish/commit/dfe77388ce56dbda064c9610325559a30a82fbb7))

# [0.24.0](https://github.com/goldcaddy77/cronfish/compare/v0.23.0...v0.24.0) (2026-12-22)


### Bug Fixes

* **alerts:** only scheduled runs count as the previous run for recovery (POS-555) ([734e835](https://github.com/goldcaddy77/cronfish/commit/734e835101175ff244954c746d0402d92c576427))
* **daemon:** beat the heartbeat first and run housekeeping off the tick ([#40](https://github.com/goldcaddy77/cronfish/issues/40)) ([17a5855](https://github.com/goldcaddy77/cronfish/commit/17a585559d25772d34954cc265f80b780d7e4101))
* **daemon:** reconcile runs orphaned by a daemon restart on boot (POS-953) ([#44](https://github.com/goldcaddy77/cronfish/issues/44)) ([cfd09ab](https://github.com/goldcaddy77/cronfish/commit/cfd09ab48d49131967a1d9919b9ef70e47236fc9))
* **runner:** keep the concurrency lock held while a killed runner's job still runs (POS-1566) ([#47](https://github.com/goldcaddy77/cronfish/issues/47)) ([9629b0d](https://github.com/goldcaddy77/cronfish/commit/9629b0d59f0bf6b5060b750452e0c7e023cf1921))
* **runner:** one Postgres connection per job run (POS-1677) ([#45](https://github.com/goldcaddy77/cronfish/issues/45)) ([f28b4ac](https://github.com/goldcaddy77/cronfish/commit/f28b4ac0164db6c720dc2bd0b7ac14a68f144cd6))
* **store:** cap the Postgres pool at 2 connections with a 20s idle timeout (POS-1166) ([#42](https://github.com/goldcaddy77/cronfish/issues/42)) ([5ae1adc](https://github.com/goldcaddy77/cronfish/commit/5ae1adcbfcc555f107081bdb6c066a15eced7f4d))


### Features

* **models:** send subconscious/* models through Broker (POS-2311) ([#46](https://github.com/goldcaddy77/cronfish/issues/46)) ([78cd9f1](https://github.com/goldcaddy77/cronfish/commit/78cd9f13450a85478f5dbd1a152f66848ec0a424))
* **runner:** record a clean exit that reports ok:false as a failed run ([#43](https://github.com/goldcaddy77/cronfish/issues/43)) ([dfe7738](https://github.com/goldcaddy77/cronfish/commit/dfe77388ce56dbda064c9610325559a30a82fbb7))

# [0.23.0](https://github.com/goldcaddy77/cronfish/compare/v0.22.0...v0.23.0) (2026-08-31)


### Features

* inject a system prompt into .md jobs via claude.entrypoint_command ([e7dc8d0](https://github.com/goldcaddy77/cronfish/commit/e7dc8d075918f2561e7607736416ddc7ef3e9cc6))

# [0.22.0](https://github.com/goldcaddy77/cronfish/compare/v0.21.5...v0.22.0) (2026-08-26)


### Features

* **schedule:** warn on a cron that pins both day-of-month and month ([#35](https://github.com/goldcaddy77/cronfish/issues/35)) ([679e74f](https://github.com/goldcaddy77/cronfish/commit/679e74fbe926df0c9a9edccabfa29a15e6dd34a1))

## [0.21.5](https://github.com/goldcaddy77/cronfish/compare/v0.21.4...v0.21.5) (2026-08-26)


### Bug Fixes

* **daemon:** one sentinel per broken job, not two ([#34](https://github.com/goldcaddy77/cronfish/issues/34)) ([0c7c2ff](https://github.com/goldcaddy77/cronfish/commit/0c7c2ff33c81ffef05516da2e0f51b4847cbacdf))

## [0.21.4](https://github.com/goldcaddy77/cronfish/compare/v0.21.3...v0.21.4) (2026-08-26)


### Bug Fixes

* **new:** write before reporting in --json, and let --dir reach into the cron tree ([#33](https://github.com/goldcaddy77/cronfish/issues/33)) ([94f7d4f](https://github.com/goldcaddy77/cronfish/commit/94f7d4f32e7d2bbb2251a165d361f94d96a14f8d))

## [0.21.3](https://github.com/goldcaddy77/cronfish/compare/v0.21.2...v0.21.3) (2026-08-26)


### Bug Fixes

* **list:** describe a one-time job by its run_at, not as BAD ([#32](https://github.com/goldcaddy77/cronfish/issues/32)) ([c6aeb7d](https://github.com/goldcaddy77/cronfish/commit/c6aeb7d0178ac486969a6db80c8eb5b1e7d197a4))

## [0.21.2](https://github.com/goldcaddy77/cronfish/compare/v0.21.1...v0.21.2) (2026-08-26)


### Bug Fixes

* **oneTime:** cast the flock symbols through unknown (TS2352 in consumers) ([#31](https://github.com/goldcaddy77/cronfish/issues/31)) ([526ad3d](https://github.com/goldcaddy77/cronfish/commit/526ad3d72078ffa303b3b9cb9999aca77493f8cb))

## [0.21.1](https://github.com/goldcaddy77/cronfish/compare/v0.21.0...v0.21.1) (2026-08-26)


### Bug Fixes

* **oneTime:** load libc lazily — a top-level dlopen broke every non-macOS import ([#30](https://github.com/goldcaddy77/cronfish/issues/30)) ([11ac9e7](https://github.com/goldcaddy77/cronfish/commit/11ac9e797205a3b8800a0d5304be2d24a049b4c3))

# [0.21.0](https://github.com/goldcaddy77/cronfish/compare/v0.20.0...v0.21.0) (2026-08-26)


### Features

* **pkg:** export the authoring seam as cronfish/authoring ([#29](https://github.com/goldcaddy77/cronfish/issues/29)) ([95f98e3](https://github.com/goldcaddy77/cronfish/commit/95f98e3237ef1e3ce51b0e4cc4d5b5dcc338c0fb))

# [0.20.0](https://github.com/goldcaddy77/cronfish/compare/v0.19.0...v0.20.0) (2026-08-26)


### Features

* cronfish new — a validated authoring front door, plus a loud load path (CAD-1587) ([#28](https://github.com/goldcaddy77/cronfish/issues/28)) ([4ba584e](https://github.com/goldcaddy77/cronfish/commit/4ba584eed185ef70fe03e64b55f9146b4032cf4f))

# [0.19.0](https://github.com/goldcaddy77/cronfish/compare/v0.18.0...v0.19.0) (2026-07-20)


### Features

* **store:** add Bun.sql Postgres backend behind CronStore (scope 2) ([54979e3](https://github.com/goldcaddy77/cronfish/commit/54979e37d2a1220dbfe37af622869731ac55c81e))

# [0.18.0](https://github.com/goldcaddy77/cronfish/compare/v0.17.0...v0.18.0) (2026-07-18)


### Features

* **daemon:** jitter the post-restore thundering herd ([8aaa0d0](https://github.com/goldcaddy77/cronfish/commit/8aaa0d04c7a7bc586b83029d19bb5e9978fa9329))

# [0.17.0](https://github.com/goldcaddy77/cronfish/compare/v0.16.2...v0.17.0) (2026-07-18)


### Features

* **prune:** age out ledger rows + daily daemon housekeeping ([c8c00e9](https://github.com/goldcaddy77/cronfish/commit/c8c00e9191750cb2a3fe92b9e9d890bcefea6d50))
* **ui:** daemon-aware dashboard — liveness banner, real next_run, catchup badge ([c9f2cde](https://github.com/goldcaddy77/cronfish/commit/c9f2cde7ed3c104d3b8a1705fd45ebc176e93d10))

## [0.16.2](https://github.com/goldcaddy77/cronfish/compare/v0.16.1...v0.16.2) (2026-07-18)


### Bug Fixes

* **daemon:** close once-job loss windows, sync stampede, lock races, stuck run requests ([3700a5f](https://github.com/goldcaddy77/cronfish/commit/3700a5fe5e34d9d96811c14518457682e0a5be51))

## [0.16.1](https://github.com/goldcaddy77/cronfish/compare/v0.16.0...v0.16.1) (2026-07-18)


### Bug Fixes

* **launchd:** kickstart daemon after bootstrap — RunAtLoad alone can pend forever ([9500483](https://github.com/goldcaddy77/cronfish/commit/9500483781185a07172553c8585ae5125bffa185))

# [0.16.0](https://github.com/goldcaddy77/cronfish/compare/v0.15.1...v0.16.0) (2026-07-18)


### Bug Fixes

* **ci:** bun install before test — croner is the package's first runtime dependency ([44610a3](https://github.com/goldcaddy77/cronfish/commit/44610a34690097a027d0cbea2bbd39a31448f6cf))
* **cli:** sync daemon-mode guard gates on installed plist OR fresh heartbeat ([37b15c4](https://github.com/goldcaddy77/cronfish/commit/37b15c4dacf4f099261fb57a11987c91f5434fe1))
* **daemon:** one-time dispatch, error triage, size+mtime scan, mutual exclusion ([f6751d2](https://github.com/goldcaddy77/cronfish/commit/f6751d2b2e0d8e22e155f15123512c6275cc62a3))
* **db:** busy_timeout, once schedule_kind, v6 backfills, request expiry, honest stats ([135732e](https://github.com/goldcaddy77/cronfish/commit/135732e285d9416d44f1df6a067b2425c153751f))
* **watchdog:** daemon restarts delay missed-run alerts, never mute them ([5d2a7c0](https://github.com/goldcaddy77/cronfish/commit/5d2a7c08fcfc488637ae4c71e6e83f8b2fe6fadd))


### Features

* **cli:** daemon install/uninstall verbs + daemon-mode sync and watchdog guards (CAD-691) ([e07c102](https://github.com/goldcaddy77/cronfish/commit/e07c10237f401f44ca8761bb02bd41a238debe1a))
* **cli:** daemon, history, stats verbs + daemon-aware run and status (CAD-691) ([55473e2](https://github.com/goldcaddy77/cronfish/commit/55473e27f99615292781b59bbc2cb2ab2aa8c9ed))
* **daemon:** 1 Hz tick loop — file sync, dispatch, run-request drain, heartbeat (CAD-691) ([bd10340](https://github.com/goldcaddy77/cronfish/commit/bd1034005b2e1e6a2f0c9b460193043834206c62))
* **daemon:** croner + next-occurrence helpers (CAD-691) ([a8bd449](https://github.com/goldcaddy77/cronfish/commit/a8bd4490446bffedd1215c3a61053a3c74be6f94))
* **daemon:** fold the watchdog in — in-daemon missed-run detection (CAD-691) ([31e87d1](https://github.com/goldcaddy77/cronfish/commit/31e87d16b5bf30775d4d71ff7b1596a9661073e2))
* **db:** daemon sync + reporting lookups (CAD-691) ([9693900](https://github.com/goldcaddy77/cronfish/commit/9693900fb6acbe80af7a2b4695f2a411dce3358f))
* **db:** v6 migration — daemon scheduler state + first-class run reporting (CAD-691) ([8e27edc](https://github.com/goldcaddy77/cronfish/commit/8e27edcf881df8e8fa48f7f7c72b8e406e2dff7a))
* **launchd:** daemon plist + injectable hot-swap install/uninstall (CAD-691) ([567f67e](https://github.com/goldcaddy77/cronfish/commit/567f67e8a798301123502ce68c233331352dc50b))
* **runner:** daemon-context env — run-request link, scheduled_for, last-run stamp (CAD-691) ([2fd281f](https://github.com/goldcaddy77/cronfish/commit/2fd281f632fb3f2bc6a74a8c52da7fa341cdafb9))

## [0.15.1](https://github.com/goldcaddy77/cronfish/compare/v0.15.0...v0.15.1) (2026-07-10)


### Bug Fixes

* **frontmatter:** make TS config-block parser comment-aware ([#24](https://github.com/goldcaddy77/cronfish/issues/24)) ([f7905fd](https://github.com/goldcaddy77/cronfish/commit/f7905fd7832fe1c8a33747015cddac97c231a73f))

# [0.15.0](https://github.com/goldcaddy77/cronfish/compare/v0.14.0...v0.15.0) (2026-07-09)


### Bug Fixes

* **runner:** release concurrency lock on SIGTERM during startup window ([2666526](https://github.com/goldcaddy77/cronfish/commit/266652607a93d6c56f846effca9eaa1618881859))


### Features

* **alerts:** slack_bot adapter — chat.postMessage via bot token ([0fe4a13](https://github.com/goldcaddy77/cronfish/commit/0fe4a13b1e37f7b1cf0d622be86636faa2fc011f))

# [0.14.0](https://github.com/goldcaddy77/cronfish/compare/v0.13.0...v0.14.0) (2026-07-05)


### Features

* **models:** subconscious/ model prefix — hosted Anthropic-compatible backend ([24f0ab4](https://github.com/goldcaddy77/cronfish/commit/24f0ab4616b60ac7c3391f59f8cf5b062b7372aa))

# [0.13.0](https://github.com/goldcaddy77/cronfish/compare/v0.12.1...v0.13.0) (2026-06-29)


### Features

* **one-time:** bound the sentinel folder and fix the one-time plist lifecycle ([3e27fb8](https://github.com/goldcaddy77/cronfish/commit/3e27fb81fa340f962d1d5a0d8c557601e75676ff))

## [0.12.1](https://github.com/goldcaddy77/cronfish/compare/v0.12.0...v0.12.1) (2026-06-25)


### Bug Fixes

* **cli:** derive version from package.json; automate releases via semantic-release ([#22](https://github.com/goldcaddy77/cronfish/issues/22)) ([886ef9e](https://github.com/goldcaddy77/cronfish/commit/886ef9ed5348e60c9c4d457d119f6ee9b3689098))
* **frontmatter:** match inline-array close bracket by scan, not lastIndexOf ([#21](https://github.com/goldcaddy77/cronfish/issues/21)) ([763a1c7](https://github.com/goldcaddy77/cronfish/commit/763a1c718835ddb8fe6e2ca587b073d5de1a029e))
