# Vendored: one-way-channel

This crate is the unmodified `channel-factory` contract from
[stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel)
at commit `25dea1b303495a7a4184af7605bbb7671ff08da6` (Apache-2.0, see `LICENSE-one-way-channel`).

It is the contract that powers the MPP `channel` intent in `@stellar/mpp`.
Trickle deploys it unchanged; the only difference is that it is built with the
workspace's `soroban-sdk` version. Upstream notes that it has not been audited.
