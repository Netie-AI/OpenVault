# Bugs

One line per bug found outside the task in hand. Rule: Netie `docs/decisions/DR-0005-log-bugs-then-fix-the-cause.md`.
Format: `- YYYY-MM-DD | open or fixed | cause-slug | what happens | where`. Three open lines with one cause means one fix at the root.
No security holes, keys or customer data here.
- 2026-12-28 | open | asked-model-ignored | naming `claude-opus-5-6` or `claude-sonnet-5-5` in `model` with no `role` got a 200 answered by `openai/gpt-oss-120b`; should serve the named model or refuse | POST /v1/chat/completions
- 2026-12-28 | open | effort-not-sent | the Anthropic hop never sends effort, so the 5.6 models always run at their default (medium) and a caller cannot ask for high | OpenMW/openmw/openvault/vault/anthropic_messages.py:38
