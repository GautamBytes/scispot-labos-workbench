# Local verification guide

Use Reset demo to return to Jazz and reload the fictional materials records. No external recipients are contacted.

1. **Jazz** — replay v2 and inspect a flagged row. Activation must be blocked. Replay v3, then edit it and verify the result is stale. Restore, replay and activate the passing revision.
2. **Scibot** — propose and approve the five-row change, edit EQ-MT-103 in the simulated second session and execute. Confirm zero writes. Propose a fresh plan, approve and execute, then retry the same request. Confirm one batch and five audit entries.
3. **Evidence** — record the sample correction and check which documents are held, which need follow-up and which are outside the window. Reapply and check the counts. Export the evidence and compare the offline verification results for the original and an edited copy.

The browser smoke tests use isolated temporary SQLite databases and signing keys. See the README for the MCP and signature verifier commands.
