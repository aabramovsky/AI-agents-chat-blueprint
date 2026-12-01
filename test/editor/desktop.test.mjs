import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { prepareDesktop } from "../../src/editor/native/desktop.mjs";
import { scratch, cleanup } from "../core/helpers.mjs";

test(
  "desktop: build the actual Windows shell, cache it, reject non-local launch URLs before showing a window",
  {
    skip: process.platform !== "win32" || process.arch !== "x64",
  },
  async (t) => {
    const home = scratch("achat-desktop");
    t.after(() => cleanup(home));
    const executable = await prepareDesktop(home);
    assert.ok(existsSync(executable));
    assert.equal(await prepareDesktop(home), executable);
    for (const url of [
      "https://example.com/",
      "http://localhost:1234/",
      "http://user@127.0.0.1:1234/",
    ]) {
      const result = spawnSync(
        executable,
        [url, join(home, "view"), join(home, "ready")],
        { windowsHide: true, timeout: 5000 },
      );
      assert.equal(result.status, 2);
    }
    assert.equal(existsSync(join(home, "view")), false);
    for (const [action, target] of [
      ["--open-web", "file:///C:/Windows/notepad.exe"],
      ["--open-web", "javascript:alert(1)"],
      ["--open-web", "shell:AppsFolder"],
      ["--open-web", "https://user:pass@example.org"],
      ["--reveal", "shell:AppsFolder"],
      ["--reveal", join(home, "missing.exe")],
    ]) {
      const result = spawnSync(executable, [action, target], { windowsHide: true, timeout: 5000 });
      assert.equal(result.status, 2, target);
    }
  },
);
