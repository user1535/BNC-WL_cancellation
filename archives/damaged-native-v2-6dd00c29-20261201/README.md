# Damaged native WL session preserved — 2026-12-01

Session `6dd00c29-50e6-4962-93b9-c548a03f5f28` was offline on resume. Its A snapshot ends inside the blocks array and its B snapshot is empty. Original runtime files, timestamps and hashes are preserved here. A leading account section records Vault 5 WL, cumulative locks 9 WL and unlocks 4 WL. This is partial recovery evidence, not a complete chain restoration.

The user explicitly selected a fresh local session after being informed that prior wWL balances and transactions could not be restored exactly. No historical assets or receipts were migrated or relabelled. Earlier execution evidence remains under the project's `results/validation/` and the prior xWL archive remains unchanged.

Do not start these snapshots directly, overwrite them, or report the historical receipts as newly executed transactions. `archive-info.json` lists the original runtime hashes, sizes and mtimes.
