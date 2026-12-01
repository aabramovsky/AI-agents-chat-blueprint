# Agents Chat 0.3.13

Topics now accept Cyrillic and other Unicode letters: `команда/перекличка`.
The CLI reports the installed package version instead of an obsolete constant.
Sending and topic queries use a locale-independent canonical spelling (NFKC,
lowercase, then NFKC). Case and equivalent Unicode spellings no longer split a topic.

Segments use letters, decimal digits, combining marks after the first character,
and hyphens, separated by `/`. Invisible characters and other punctuation are
rejected with a character code in the error. The limit is 120 canonical code points.
Participant IDs and message filenames remain ASCII. Schema v3, storage layout and
existing message bytes are unchanged; no chat reset or migration is required.

**Update every installation participating in a chat before using non-ASCII topics.**
Older versions can read these messages but cannot reply to their topics.

[User guide](../../user-guide.md) · [Install](../../../INSTALL.md) ·
[Validation](../../validation.md) · [Archive checksum](artifact.json)
