const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const InspectorSession = require("./inspector-session");
const { autocompleteConsumer } = require("./autocomplete");

const INSPECTOR_URI = "lumine://jupyter-inspector";

let subscriptions = null;
let contextSelection = null;
let kernelSelection = null;
let outputConnections = new Set();
let session = null;
let pane;

function initialPackageBatchPending() {
  const packages = lumine.packages;
  return Boolean(
    packages?.activatePromise ||
    (packages?.hasLoadedInitialPackages?.() && !packages?.hasActivatedInitialPackages?.()),
  );
}

// Window restoration reaches deserializers before package activation. Build
// the one session they and all later services share in the earlier hook.
function initialize() {
  session ??= new InspectorSession();
  pane ??= null;
}

function activate() {
  initialize();
  contextSelection = new ServiceSelection();
  kernelSelection = new ServiceSelection();
  subscriptions = new CompositeDisposable(
    contextSelection,
    kernelSelection,
    lumine.commands.add("lumine-workspace", {
      "jupyter-inspector:toggle-focus": () => toggleFocus(),
    }),
    lumine.commands.add("lumine-text-editor:not([mini])", {
      "jupyter-inspector:inspect": {
        description: "Look up what the kernel knows about the expression at the cursor.",
        didDispatch: (event) => inspect(event),
      },
    }),
    lumine.workspace.addOpener((uri) => (uri === INSPECTOR_URI ? getInspectorPane() : undefined)),
    new Disposable(() => destroyPane()),
  );
}

function deactivate() {
  subscriptions?.dispose();
  subscriptions = null;
  contextSelection = null;
  kernelSelection = null;
  for (const edge of outputConnections) edge.service = null;
  outputConnections.clear();
  outputConnections = new Set();
  destroyPane();
  session?.destroy();
  session = null;
  autocompleteConsumer.revoke();
  require("./output-renderer").set(null);
}

function consumeJupyterContext(service, delivery) {
  return contextSelection?.add(service, delivery) ?? new Disposable();
}

function reconcileKernelProvider(selection = kernelSelection, connectedSession = session) {
  if (!connectedSession || selection !== kernelSelection || connectedSession !== session) return;
  const provider = selection?.current ?? null;
  connectedSession.setProvider(
    provider,
    () => selection === kernelSelection && (selection?.current ?? null) === provider,
  );
}

function consumeJupyterKernel(provider, delivery) {
  const selection = kernelSelection;
  if (!selection) return new Disposable();
  const connectedSession = session;
  const edge = selection.add(provider, delivery);
  const connect = () => reconcileKernelProvider(selection, connectedSession);
  const refresh = () => {
    if (selection !== kernelSelection) return;
    if (selection.current && initialPackageBatchPending()) queueMicrotask(connect);
    else connect();
  };
  refresh();
  return new Disposable(() => {
    edge.dispose();
    refresh();
  });
}

function consumeJupyterOutput(service) {
  const renderer = require("./output-renderer");
  const connections = outputConnections;
  const edge = { service };
  connections.add(edge);
  const refresh = () => {
    if (connections !== outputConnections) return;
    const next = Array.from(connections).at(-1)?.service ?? null;
    if (renderer.get() !== next) renderer.set(next);
  };
  refresh();
  return new Disposable(() => {
    connections.delete(edge);
    edge.service = null;
    refresh();
  });
}

function consumeAutocompleteWatchEditor(service) {
  return autocompleteConsumer.consume(service);
}

function getInspectorPane() {
  initialize();
  if (!pane) {
    require("@lumine-code/etch").setScheduler(lumine.views);
    const InspectorPane = require("./inspector-pane");
    const created = new InspectorPane(session, (editor) =>
      autocompleteConsumer.watchPanelEditor(editor),
    );
    created.onDidDestroy(() => {
      if (pane === created) {
        pane = null;
      }
    });
    pane = created;
  }
  return pane;
}

function destroyPane() {
  pane?.destroy();
  pane = null;
}

function deserializeInspectorPane() {
  return getInspectorPane();
}

/**
 * Inspect whatever the cursor is on. The expression comes from the provider
 * rather than being parsed here, so it is the same one the REPL would run.
 */
function inspect(event) {
  const editor = lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false });
  if (!editor) return;
  const connectedSession = session;
  if (!connectedSession) return;
  reconcileKernelProvider(kernelSelection, connectedSession);
  const { provider } = connectedSession;
  const current = connectedSession.captureProvider(provider);
  if (!current()) return;
  const kernel = provider?.getKernelForEditor(editor);
  if (!current()) return;
  connectedSession.setKernel(kernel);
  if (!current()) return;
  lumine.workspace.showDockItem(getInspectorPane());
  if (!kernel || !current()) return;

  const expression = contextSelection?.current?.getExpressionAtCursor(editor) || "";
  if (!current()) return;
  const store = connectedSession.storeFor(kernel);
  if (!store) return;
  if (!expression) {
    store.setError("No code to introspect!");
    return;
  }

  store.loadExpression(expression);
}

function toggleFocus() {
  reconcileKernelProvider();
  const item = getInspectorPane();
  if (item.element.contains(item.element.ownerDocument.activeElement)) {
    lumine.workspace.getCenter().activate();
  } else {
    lumine.workspace.showDockItem(item, { focus: true })?.focus?.();
  }
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "jupyter-inspector",
      tips: [
        "You can look up the documentation for whatever is under the cursor with {{ 'jupyter-inspector:inspect' | keystroke }}",
      ],
    };
  },

  initialize,
  activate,
  deactivate,
  deserializeInspectorPane,
  consumeJupyterKernel,
  consumeJupyterContext,
  consumeJupyterOutput,
  consumeAutocompleteWatchEditor,
  INSPECTOR_URI,
};
