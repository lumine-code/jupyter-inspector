const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const manifest = require("../../package.json");
const main = require("../../lib/main");
const InspectorSession = require("../../lib/inspector-session");
const InspectorPane = require("../../lib/inspector-pane");

const DESERIALIZER = "jupyter-inspector/InspectorPane";
const STATE = { deserializer: DESERIALIZER };

function fakeProvider() {
  return {
    getActiveKernel: () => null,
    onDidChangeKernel: () => ({ dispose() {} }),
    onDidRemoveKernel: () => ({ dispose() {} }),
  };
}

describe("jupyter inspector pane persistence", () => {
  let loadedPackage = null;

  afterEach(async () => {
    if (loadedPackage && lumine.packages.isPackageActive(loadedPackage.name)) {
      await lumine.packages.deactivatePackage(loadedPackage.name);
    } else {
      main.deactivate();
    }
    if (loadedPackage && lumine.packages.isPackageLoaded(loadedPackage.name)) {
      await lumine.packages.unloadPackage(loadedPackage.name);
    }
    loadedPackage = null;
  });

  it("declares the namespaced deserializer and serializes only its identity", () => {
    assert.deepEqual(manifest.deserializers, {
      [DESERIALIZER]: "deserializeInspectorPane",
    });

    main.initialize();
    const restored = main.deserializeInspectorPane();

    assert.deepEqual(restored.serialize(), STATE);
    assert.equal(restored.getDefaultLocation(), "right");
    assert.deepEqual(restored.getAllowedLocations(), ["right", "left"]);
  });

  it("round-trips through the manifest-registered proxy before activation", (t) => {
    const sourceSession = new InspectorSession();
    const source = new InspectorPane(sourceSession, () => {});
    const state = source.serialize();
    source.destroy();
    sourceSession.destroy();

    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, "../../spec", ".."));

    const restored = lumine.deserializers.deserialize(state);

    assert.ok(restored);
    assert.deepEqual(restored.serialize(), state);
    assert.equal(lumine.deserializers.deserialize(restored.serialize()), restored);
    assert.equal(loadedPackage.mainInitialized, true);
    assert.equal(loadedPackage.mainActivated, false);
  });

  it("keeps the restored singleton through activation and recreates it after close", async () => {
    main.initialize();
    const restored = main.deserializeInspectorPane();

    main.activate();
    const opened = await lumine.workspace.open(main.INSPECTOR_URI, { searchAllPanes: true });

    assert.equal(opened, restored);
    assert.equal(
      lumine.workspace.getPaneItems().filter((item) => item.getURI?.() === main.INSPECTOR_URI)
        .length,
      1,
    );

    restored.destroy();
    const reopened = await lumine.workspace.open(main.INSPECTOR_URI, { searchAllPanes: true });
    assert.notEqual(reopened, restored);
  });

  it("connects a late kernel provider to the restored pane's existing session", () => {
    main.initialize();
    const restored = main.deserializeInspectorPane();
    const component = restored.component;
    assert.equal(component.session.provider, null);

    main.activate();
    const provider = fakeProvider();
    const service = main.consumeJupyterKernel(provider);

    assert.equal(restored.component, component);
    assert.equal(component.session.provider, provider);
    service.dispose();
  });
});
