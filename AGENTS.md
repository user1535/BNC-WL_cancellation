# Independent local cancellation experiment

This folder implements the user's 2026-11-26 request for a separate prototype of the professor's monitor-and-cancel bridge. It does not replace or migrate BNC-WL's signature bridge.

The user's later 2026-11-26 correction removes xWL: chain A locks native WL in NativeWLVault; chain B mints wWL after its challenge period; burning wWL authorizes a challenged native WL unlock on A. Chain A must expose no ERC-20 issuance or local token-redemption API. Use protocol professor-lock-mint-cancel-v2 with a new session. Preserve the previous xWL experiment in archives/ without asset migration or relabelling its receipts.

- Local Anvil chains 31337/31338 only; loopback RPC ports 8693/8694; UI port 8680.
- Newly initiated Lock/Burn flows automatically register the receipt-bound claim and, by default, execute it after the destination-chain challenge period. Persist per-session/per-wallet browser journals before broadcast, serialize writes across tabs, and retain error/manual recovery. Never sweep historical sources or claims merely on connection. Users sign asset transactions and claims in the browser. The watcher automatically signs and submits **cancellation transactions only**, using a separate public Anvil fixture account.
- Claims have a challenge period and require no operator approval signature. This is a trusted watcher/RPC experiment, with no source consensus/finality proof. Invalid claims can execute when timely cancellation fails.
- Never import or modify the existing project's sessions, source, proofs, launchers or progress records. No RISC Zero, MPT, roots, external deployment, or real assets.
- Persist this experiment's chain snapshots and deployment manifest under runtime/; execution evidence under results/validation/. Keep README.md accurate.

## 2026-12-01 resume

Previous session 6dd00c29-50e6-4962-93b9-c548a03f5f28 had truncated A JSON and empty B state. The user explicitly authorized preserving the damaged records and starting a fresh local session without migrating old test balances. The damaged runtime is preserved byte-for-byte under archives/damaged-native-v2-6dd00c29-20261201/. Existing xWL archive and old validation evidence remain historical and immutable.

Active session: 2e3358ae-cb56-49bb-87ac-b03dc2e179b8. New validation belongs under results/validation/auto-claim-20261201/. The launcher now preflights complete JSON snapshots, loads with --load-state only, checkpoints atomically every15s with one previous generation, and snapshots after stopping watcher on shutdown. Never revert to direct non-atomic Anvil periodic writes.
