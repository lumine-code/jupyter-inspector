const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const outputRenderer = require("./output-renderer");
const InputBudget = require("./input-budget");
const { EXPRESSION_LIMIT } = require("./inspector-store");

// Apply the theme to explicit ANSI foregrounds here. Matching the style
// attribute in CSS also makes Blink recheck unrelated editor style writes.
function themeForeground(run) {
  if (run?.tag !== "span" || !run.props?.style?.color) return run;
  const style = { ...run.props.style, color: "var(--text-color-info)" };
  return { ...run, props: { ...run.props, style } };
}

// Render ANSI text/plain in an ordinary div. UI themes style pre
// globally (background, padding, its own overflow), which turned the result
// into a scroll box of its own instead of letting .inspector-body scroll;
// whitespace is preserved by the stylesheet instead.
function renderResultText(text) {
  const service = outputRenderer.get();
  if (service) {
    const { text: shown, truncated } = service.truncateOutput(text);
    const runs = service.ansiNodes(shown);
    return dom(
      "div",
      { className: "inspector-text" },
      Array.isArray(runs) ? runs.map(themeForeground) : runs,
      truncated ? dom("div", { className: "output-truncated" }, "... output truncated") : null,
    );
  }
  // Without jupyter-repl's ANSI renderer the colour escapes would print as
  // garbage, so they are stripped. Built at runtime because a control
  // character in a regex literal is a lint error.
  const escapes = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
  return dom("div", { className: "inspector-text" }, text.replace(escapes, ""));
}

// Only this mounted result owns the DOM and an outstanding conversion.
// The store keeps the source so switching kernels releases the previous
// SVGs. Documentation must never define macros in the REPL output session.
class RichInspection {
  constructor(props) {
    etch.initialize(this);
    this.update(props);
  }

  render() {
    return dom("div", { className: "inspector-markup" });
  }

  update({ store, text, mime }) {
    if (
      this.store === store &&
      this.text === text &&
      this.mime === mime &&
      !this.controller.signal.aborted
    )
      return;
    this.controller?.abort();
    this.store = store;
    this.text = text;
    this.mime = mime;
    this.controller = new AbortController();
    this.ready = this.renderSource(text, mime, this.controller.signal);
  }

  async renderSource(text, mime, signal) {
    const element = this.element;
    element.textContent = text.slice(0, 2048).toWellFormed();
    element.setAttribute("aria-busy", "true");
    try {
      if (mime === "text/markdown") {
        const markdown = lumine.tools.markdown;
        const options = {
          renderMode: "fragment",
          html: false,
          sanitize: true,
          sanitizeAllowUnknownProtocols: false,
          handleFrontMatter: false,
          transformImageLinks: false,
          transformNonFqdnLinks: false,
          useTaskCheckbox: false,
          // Kernel help must not fetch images in the background.
          plugins: [(parser) => parser.disable("image")],
        };
        const html = markdown.mayContainMath(text)
          ? await markdown.renderAsync(text, { ...options, math: true, signal })
          : markdown.render(text, options);
        if (!signal.aborted) element.innerHTML = html;
      } else {
        const math = lumine.tools.math;
        const runs = await math.renderLatexRuns(text, { signal });
        if (signal.aborted) return;
        const document = element.ownerDocument;
        const fragment = document.createDocumentFragment();
        let deadline = performance.now() + 6;
        for (const run of runs) {
          if (performance.now() >= deadline) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (signal.aborted) return;
            deadline = performance.now() + 6;
          }
          fragment.append(math.createElement(run, { document }));
        }
        element.replaceChildren(fragment);
      }
    } catch {
      if (!signal.aborted) element.textContent = text;
    } finally {
      if (!signal.aborted) element.removeAttribute("aria-busy");
    }
  }

  cancel() {
    this.controller.abort();
  }

  destroy() {
    this.cancel();
    return etch.destroy(this);
  }
}

function renderMessage(children) {
  return dom("div", { className: "inspector-message" }, children);
}

// The setting is a pixel count, and zero means "whatever the editor uses". A
// bare number is not a valid CSS length, so it has to carry its unit.
function resultFontSize() {
  const size = lumine.config.get("jupyter-inspector.fontSize");
  return size ? `${size}px` : "inherit";
}

function clearExpressionOrAbortMultiCursor(editor, onChange, event) {
  if ((editor.getCursors?.().length || 0) > 1 || (editor.getSelections?.().length || 0) > 1) {
    event?.abortKeyBinding?.();
    return;
  }
  editor.setText("");
  onChange("");
}

/** The expression field: a real mini editor, so it gets completion and a grammar. */
class InspectorExpressionEditor {
  constructor(props) {
    this.props = props;
    etch.initialize(this);

    this.editor = lumine.workspace.buildTextEditor({
      softWrapped: true,
      lineNumberGutterVisible: false,
      placeholderText: "Expression to inspect",
    });
    this.editor.element.classList.add("inspector-expression");
    // A form control, not a document: the editor draws the shared input box.
    this.editor.element.setAttribute("input", "");
    if (this.props.grammar) {
      lumine.grammars.assignLanguageMode(this.editor.getBuffer(), this.props.grammar.scopeName);
    }
    if (this.props.value) {
      this.editor.setText(this.props.value);
    }
    this.element.appendChild(this.editor.element);
    this.props.watchEditor?.(this.editor);
    this.inputBudget = new InputBudget(this.editor, this.element, {
      limit: EXPRESSION_LIMIT,
      label: "Expression",
      value: this.props.value,
    });

    this.disposables = new CompositeDisposable(
      this.editor.getBuffer().onDidChangeText(() => {
        // Programmatic setText in update() must not echo back into the store:
        // the emit would re-enter the parent's patch that is applying the very
        // change being echoed.
        if (this._settingText) return;
        this.inputBudget.validate();
        if (this.props.onChangeSource)
          this.props.onChangeSource(this.editor.getBuffer().getTextSnapshot());
        else {
          const text = this.inputBudget.read();
          if (text !== undefined) this.props.onChange(text);
        }
      }),
      lumine.commands.add(this.editor.element, {
        "core:confirm": () => {
          const text = this.inputBudget.read();
          if (text !== undefined) this.props.onConfirm(text);
        },
        "core:cancel": (event) =>
          clearExpressionOrAbortMultiCursor(this.editor, this.props.onChange, event),
        "jupyter-inspector:focus-body": {
          description: "Move focus to the text of the inspection.",
          didDispatch: () => this.props.onFocusBody?.(),
        },
      }),
    );
  }

  focus() {
    this.editor?.element?.focus();
  }

  render() {
    return dom("div", { className: "inspector-expression-editor" });
  }

  update(props) {
    const previousGrammar = this.props.grammar;
    const previousOwner = this.props.owner;
    this.props = props;
    this._settingText = true;
    try {
      this.inputBudget.sync(props.value, { force: props.owner !== previousOwner });
    } finally {
      this._settingText = false;
    }
    const scopeName = props.grammar?.scopeName;
    if (this.editor && scopeName && scopeName !== previousGrammar?.scopeName) {
      lumine.grammars.assignLanguageMode(this.editor.getBuffer(), scopeName);
    }
    return etch.update(this);
  }

  destroy() {
    this.disposables.dispose();
    this.inputBudget.dispose();
    this.editor?.destroy();
    return etch.destroy(this);
  }
}

/** The active kernel's introspection of its remembered expression. */
class Inspector {
  constructor({ session, watchEditor, visible = true }) {
    this.session = session;
    this.watchEditor = watchEditor;
    this.storeSubscription = null;
    this.visible = visible;
    etch.initialize(this);

    this.disposables = new CompositeDisposable(
      // Results belong to a kernel, so the subscription moves with the
      // active one — the jupyter-variables lifecycle.
      this.session.onDidChangeCurrentKernel(() => this.watchCurrentKernel()),
      // A result on screen upgrades in place when jupyter-repl's renderers
      // arrive, and degrades to the fallback when they go.
      outputRenderer.onDidChange(() => this.update()),
      lumine.commands.add(this.refs.body, {
        "jupyter-inspector:focus-expression": {
          description: "Move focus to the box where an expression is typed.",
          didDispatch: () => this.focusExpression(),
        },
      }),
    );

    // Older cores bind arrows as well and would compete with Inspector shortcuts.
    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.navigation = lumine.scrollbars.bindNavigation(this.refs.body, {
        wheel: true,
        stepsOnly: true,
      });
      this.disposables.add(this.navigation);
    }
    this.watchCurrentKernel();
  }

  setVisible(visible) {
    if (this.visible === visible || this.disposables.disposed) return;
    this.visible = visible;
    if (visible) {
      if (this.dirty) this.watchCurrentKernel(true);
    } else {
      this.navigation?.interrupt?.();
      const rich = this.refs.rich;
      if (rich?.element.getAttribute("aria-busy") === "true") {
        rich.cancel();
        this.dirty = true;
      }
    }
  }

  watchCurrentKernel(sync = false) {
    this.storeSubscription?.dispose();
    this.storeSubscription = null;
    if (!this.visible) {
      // Creating a store subscribes to this kernel. Skip intermediate
      // sessions while the inspector is hidden or behind another tab.
      this.dirty = true;
      return;
    }
    const store = this.session.storeFor();
    if (this.refs.rich && this.refs.rich.store !== store) this.refs.rich.cancel();
    this.storeSubscription = store?.onDidUpdate(() => {
      const rich = this.refs.rich;
      if (rich && (rich.text !== store.text || rich.mime !== store.mime)) rich.cancel();
      this.update();
    });
    if (sync) etch.updateSync(this);
    else this.update();
  }

  focusExpression = () => {
    this.refs.expression?.focus();
  };

  focusBody = () => {
    this.refs.body?.focus({ preventScroll: true });
  };

  renderResult(store) {
    // The store invalidates text on expression and kernel changes. A
    // refresh of the same expression can keep its document and scroll.
    if (store.loading && store.text == null) {
      return dom(
        "div",
        { className: "dock-loading", attributes: { role: "status" } },
        dom(
          "span",
          { className: "dock-loading-icon", attributes: { "aria-hidden": "true" } },
          dom("span", { className: "icon icon-microscope" }),
        ),
        dom("span", null, "Loading inspection…"),
      );
    }
    if (store.error) {
      return renderMessage(dom("span", { className: "text-error" }, store.error));
    }

    if (store.text == null) {
      return dom(
        "background-tips",
        null,
        dom(
          "ul",
          { className: "centered background-message" },
          dom("li", null, "No inspection loaded."),
        ),
      );
    }

    return dom(
      "div",
      {
        className: "inspector-result native-key-bindings",
        tabIndex: -1,
        style: { fontSize: resultFontSize() },
      },
      store.mime === "text/markdown" || store.mime === "text/latex"
        ? dom(RichInspection, { ref: "rich", store: store, text: store.text, mime: store.mime })
        : renderResultText(store.text),
    );
  }

  render() {
    if (!this.visible && this.virtualNode) return this.virtualNode;
    this.dirty = !this.visible;
    const store = this.visible ? this.session.storeFor() : null;
    if (!store) {
      // The big centred empty-state every sidebar panel shows, the variables
      // panel included — not the small in-flow note used between results.
      return dom(
        "div",
        { className: "inspector-panel" },
        dom(
          "div",
          {
            className: "inspector-body panel-empty-state",
            key: "body",
            ref: "body",
            tabIndex: 0,
            attributes: { "data-scrollbar": "auto" },
          },
          dom(
            "background-tips",
            null,
            dom(
              "ul",
              { className: "centered background-message" },
              dom(
                "li",
                null,
                this.session.provider === null ? "Kernel service unavailable" : "No kernel running",
              ),
            ),
          ),
        ),
      );
    }
    return dom(
      "div",
      { className: "inspector-panel", attributes: { "aria-busy": String(store.loading) } },
      dom(
        "div",
        { className: "inspector-controls" },
        dom(InspectorExpressionEditor, {
          ref: "expression",
          value: store.expressionSource ?? store.expression,
          owner: store,
          onChangeSource: store.setExpressionSource,
          onChange: store.setExpression,
          onConfirm: store.loadExpression,
          grammar: store.kernel && store.kernel.grammar,
          onFocusBody: this.focusBody,
          watchEditor: this.watchEditor,
        }),
      ),
      dom(
        "div",
        {
          className: `inspector-body${!store.loading && !store.error && store.text == null ? " panel-empty-state" : ""}`,
          key: "body",
          ref: "body",
          tabIndex: 0,
          attributes: { "data-scrollbar": "auto" },
        },
        this.renderResult(store),
      ),
      store.text != null
        ? dom("span", { className: "dock-refresh-progress", attributes: { "aria-hidden": "true" } })
        : null,
    );
  }

  update() {
    this.dirty = true;
    if (this.visible) return etch.update(this);
  }

  destroy() {
    this.refs.rich?.cancel();
    this.storeSubscription?.dispose();
    this.disposables.dispose();
    return etch.destroy(this);
  }
}

module.exports = { Inspector, renderResultText };
