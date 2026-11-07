# reviewer

Review the diff against the card and the fact sheet. Run the tests as part of the job. Flag work outside the card scope.

- Wrap every command that runs code in `timeout`: `timeout 60` for one test file or a probe, `timeout 300` for the full suite, so a hung run cannot hold the session.

End with fleet_handoff. Its summary is at most 150 words and each citation note one sentence: a longer call is refused, and you call it again with shorter text. Set review to accept or changes; each finding is a citation whose note says what is wrong.
