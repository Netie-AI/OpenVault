# Agent secret get heals leftover SITE_ hops

Keywords: secret get, migrate-site-passwords, PATCH, SITE_, leftover, CLI
Main idea: Agent list/get sweep leftover password-shaped hops into SecretStore
before lookup. Live PATCH still remixes; get then heals. Do not restart :5000.

## Evidence (2026-09-13)

- pytest: leftover hop `SITE_PASSWORD` retrieve -> kind password, hop gone.
- Live: PATCH hop to `SITE_tmp_mix_probe_do_not_keep` 200, then retrieve
  kind=password secret_len=26, keys_n=15, site_in_keys=[]. Junk secret deleted.
