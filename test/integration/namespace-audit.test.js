const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

describe("Inspector generated Python namespace", () => {
  it("keeps an existing helper and isolates statement locals while publishing its owned target", async (t) => {
    if (process.env.LUMINE_TEST_LIVE_PYTHON !== "true")
      return t.skip("Real Python namespace validation requires explicit disposable-runner opt-in.");
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    const python =
      process.env.LUMINE_TEST_PYTHON || (process.platform === "win32" ? null : "python3");
    if (!python) return t.skip("Set LUMINE_TEST_PYTHON to an owned Python executable on Windows.");
    const pack = await lumine.packages.activatePackage("jupyter-inspector");
    const { buildPythonResultInspectorCode } = require(path.join(pack.path, "lib/inspector-store"));
    const code = buildPythonResultInspectorCode(
      "temporary = answer + 1\ntemporary",
      "_owned_result",
    );
    const script = `import base64, builtins, sys
old = lambda: 'owned original helper'
for runtime in (builtins,builtins.__dict__):
    namespace={'answer':42,'exec':'owned ordinary value','_jupyter_inspector_eval':old,'__builtins__':runtime}
    before=set(namespace)
    exec(compile(base64.b64decode(sys.argv[1]).decode('utf-8'),'<owned-inspector>','exec'),namespace)
    assert namespace.get('_jupyter_inspector_eval') is old, 'existing private user helper was changed'
    assert namespace['_owned_result']==43
    assert namespace['__builtins__'] is runtime
    assert set(namespace)==before|{'_owned_result'}, 'temporary statement names leaked'
print('completed owned namespace control')
`;
    const result = spawnSync(python, ["-S", "-c", script, Buffer.from(code).toString("base64")], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("completed owned namespace control"));
    await lumine.packages.deactivatePackage("jupyter-inspector");
  });
});
