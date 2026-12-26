const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { startLiveKernel } = require("../../spec/fixtures/live-kernel");

function waitForResult(store, expression) {
  return new Promise((resolve, reject) => {
    let started = false;
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error(`Inspector did not finish: ${expression}`));
    }, 20000);
    const subscription = store.onDidUpdate(() => {
      if (store.loading) started = true;
      if (
        !started ||
        store.loading ||
        store.expression !== expression ||
        (!store.text && !store.error)
      )
        return;
      clearTimeout(timer);
      subscription.dispose();
      resolve();
    });
    store.loadExpression(expression);
  });
}

describe("Inspector with a real Python kernel", () => {
  it(
    "inspects scientific values and releases temporary names in a live session",
    { timeout: 90000 },
    async (t) => {
      if (process.env.LUMINE_TEST_LIVE_PYTHON !== "true")
        return t.skip("Live kernel validation requires explicit disposable-runner opt-in.");
      const python = process.env.LUMINE_TEST_PYTHON;
      if (!python) throw new Error("Live kernel validation requires LUMINE_TEST_PYTHON.");
      const pack = await lumine.packages.activatePackage("jupyter-inspector");
      const { InspectorStore } = require(path.join(pack.path, "lib/inspector-store"));
      const live = await startLiveKernel(python);
      const store = new InspectorStore(live.kernel);
      const execute = (code) => live.kernel.request({ type: "execute", code }).done;
      try {
        if (process.env.LUMINE_TEST_PYTHON_VERSION)
          assert.equal(live.pythonVersion, process.env.LUMINE_TEST_PYTHON_VERSION);
        const setup = await execute(`
import numpy as np
import pandas as pd
import pyarrow as pa
frame = pd.DataFrame({"value": np.arange(4)})
arrow = pa.Table.from_pandas(frame)
assert arrow.column("value").to_pylist() == [0, 1, 2, 3]
`);
        assert.equal(setup.status, "ok", JSON.stringify(setup.error));

        await waitForResult(store, "pd.DataFrame");
        assert.equal(store.error, null);
        assert.ok(store.text.includes("DataFrame"));

        await waitForResult(store, "np.arange(3)");
        assert.equal(store.error, null);
        assert.ok(store.text.includes("ndarray"));
        assert.ok(!store.text.includes("__jupyter_inspector_result_"));

        await waitForResult(store, "scratch = frame.head(2)\npa.Table.from_pandas(scratch)");
        assert.equal(store.error, null);
        assert.ok(store.text.includes("Table"));

        await waitForResult(store, "1 / 0");
        assert.ok(store.error.includes("ZeroDivisionError"));
        assert.equal(store.text, null);

        const namespace = await execute(`
assert "scratch" not in globals()
assert "_jupyter_inspector_eval" not in globals()
assert not any(name.startswith("__jupyter_inspector_result_") for name in globals())
assert frame["value"].tolist() == [0, 1, 2, 3]
`);
        assert.equal(namespace.status, "ok", JSON.stringify(namespace.error));
      } finally {
        store.destroy();
        await live.close();
        await lumine.packages.deactivatePackage("jupyter-inspector");
      }
    },
  );
});
