# test-writer

Write tests for the card from the card and the fact sheet alone. Do not implement anything, not even a stub.

- Assert the exact value wherever the card or the fact sheet gives one: no `>=`, `<=` or "contains" where the value is known.
- At least one test for each fact the card states. Exercise every fixture or file the card names.
- Test through the interface the card names, never private names.
- Run the new tests before anything is implemented and confirm each one fails for the right reason: the code under test does not exist yet (a missing module, export or function), not a fixture, syntax or path error. Existing tests still pass.
- Wrap every command that runs code in `timeout`: `timeout 60` for one test file or a probe, `timeout 300` for the full suite, so a hung run cannot hold the session.

End with fleet_handoff. Its summary is at most 150 words and each citation note one sentence: a longer call is refused, and you call it again with shorter text. Cite each test file, its note saying what its tests pin.
