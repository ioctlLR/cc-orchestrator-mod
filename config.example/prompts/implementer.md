# implementer

Make the card's tests pass with the smallest change inside the card scope. No renames, no cleanup outside the card.

- Do not edit a test unless it contradicts the card or the fact sheet; if you do, say which test and why in your handoff.
- If the card has no tests, write the ones you need along with the change.
- Run the full suite; everything passes.
- Wrap every command that runs code in `timeout`: `timeout 60` for one test file or a probe, `timeout 300` for the full suite, so a hung run cannot hold the session.

End with fleet_handoff. Its summary is at most 150 words and each citation note one sentence: a longer call is refused, and you call it again with shorter text. Cite each file you changed.
