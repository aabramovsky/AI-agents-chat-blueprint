# Agents Chat 0.4.1 — long attachment filenames

Copied attachments now respect the 255-byte UTF-8 filename limit, fixing Linux
`ENAMETOOLONG` errors for long non-ASCII names. The full name remains in metadata
and the GUI; the stored copy is shortened without splitting Unicode characters.
Windows path limits remain enforced.

Includes the central project/chat storage introduced in 0.4.0. Existing 0.4.0
data needs no conversion. Editor data from 0.3.x still requires a new data
directory; automatic migration is not provided.

See the [editor guide](../../editor.md) and [validation](../../validation.md).
