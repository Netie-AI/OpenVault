# Live OpenVault 400 vs green hop tests

keywords: [400, google, primary, hop_rejected, continue_chain, crew]
main_idea: Disk tests 5 passed. Live pid 43940 from 2026-09-11 still job=dead on hop 400/404. Google was role=primary.

cite: D:\Cortex\docs\subagents_findings\2026-09-13_ov-google-primary-400.md

`check_fallback_error(400/404)` now `hop_rejected`. `test_proxy_400_then_backup_succeeds` pins the walk.

Restart one `openmw console --port 5000` when RAM >= 2 GB, then unseal. Do not start a second :5000.
