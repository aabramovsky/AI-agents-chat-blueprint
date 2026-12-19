# Development

No npm runtime dependencies are required. With Node.js 24 and Git:

```sh
node scripts/test.mjs
node scripts/package.mjs
python scripts/package-zip.py <package-dir> <archive.zip>
```

`package-zip.py` packs a release directory into a portable ZIP: exactly the
manifest's files, forward slashes in entry names, and a read-back of the result.

Use `ACHAT_TEST_TMP` for test scratch space. On Windows, `ACHAT_NODE_ARCHIVE`
selects the pinned official ZIP for the offline installation test. Optional
historical corpus checks use `ACHAT_TEST_CORPORA`; private corpora are excluded.
To run the optional Windows OpenCode checks, set `ACHAT_TEST_OPENCODE_EXE`
and `ACHAT_TEST_OPENCODE_ARCHIVE` to the pinned 2.5.1 executable and ZIP.
The tests use temporary profiles and a local model simulator. Migration
checks that require older source snapshots skip if those are unavailable.
GitHub Actions runs source tests and packaged installation on all three OSes.

Runtime code is in `src/`, installation logic in `bootstrap/`. Change the package
version whenever the installable payload changes. Architecture and protocol
details are in [architecture](architecture.md) and [specification](specification.md).

## Keep the guides aligned

When a control, installer option or permission changes, check both overview
pages and both quick starts. Match labels to the English and Russian catalogs.
Update the relevant [English guide](start.md), [Russian reference](editor.md)
and [agent map](../llms.txt) in the same change. When changing the release,
verify the ZIP name, receipt and file count in the installation guide and on
the project site. Check the site at its repository prefix with JavaScript off.
Use a fictional project for any replacement screenshots or demo.

## License

[MIT](../LICENSE). Use, modify and redistribute, including commercially, while
retaining the copyright and license notice. Optional models and third-party components retain their own terms.
