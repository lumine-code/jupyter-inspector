const { AnimationFrame, CompositeDisposable, Disposable, Emitter } = require("lumine");
const { Inspector } = require("./inspector");

const INSPECTOR_URI = "lumine://jupyter-inspector";

class InspectorPane {
  constructor(session, watchEditor) {
    this.emitter = new Emitter();
    this.session = session;
    this.element = document.createElement("div");
    this.element.classList.add("jupyter-inspector");
    this.element.tabIndex = -1;

    this.component = new Inspector({ session, watchEditor, visible: false });
    this.element.appendChild(this.component.element);

    this.focusFrame = new AnimationFrame();
    this.element.addEventListener("focus", this.redirectFocus);
    this.disposer = new CompositeDisposable(
      this.focusFrame,
      lumine.workspace.observeDockItemVisibility(this, (visible) =>
        this.component.setVisible(visible),
      ),
      new Disposable(() => this.element.removeEventListener("focus", this.redirectFocus)),
      new Disposable(() => this.component.destroy()),
      lumine.commands.add(this.element, {
        "jupyter-inspector:scroll-up": {
          description: "Scroll the inspection up.",
          didDispatch: (event) => this.scroll(event, -1),
        },
        "jupyter-inspector:scroll-down": {
          description: "Scroll the inspection down.",
          didDispatch: (event) => this.scroll(event, 1),
        },
      }),
    );
  }

  getTitle = () => "Inspector";
  getIconName = () => "microscope";
  getURI = () => INSPECTOR_URI;
  getDefaultLocation = () => "right";
  getAllowedLocations = () => ["right", "left"];

  // Prefer the expression field, so the pane opens ready to type; fall back to
  // the result body when there is no field yet.
  getFocusTarget() {
    return (
      this.element.querySelector("lumine-text-editor.inspector-expression") ||
      this.element.querySelector(".inspector-body") ||
      this.element
    );
  }

  didAttachToWindow() {
    if (this.focusFrame.pending) this.redirectFocus();
  }

  redirectFocus = () => {
    const document = this.element.ownerDocument;
    if (document.activeElement !== this.element) return this.focusFrame.cancel();
    this.focusFrame.schedule(document.defaultView, () => {
      // Re-resolve the target after any render or provider replacement.
      if (
        this.element.ownerDocument === document &&
        document.activeElement === this.element &&
        document.hasFocus()
      )
        this.focus();
    });
  };

  focus = () => {
    this.getFocusTarget().focus?.({ preventScroll: true });
  };

  scroll(event, direction) {
    event?.stopPropagation?.();
    const target = this.element.querySelector(".inspector-body");
    if (
      this.destroyed ||
      !this.component.visible ||
      !target ||
      target.classList.contains("panel-empty-state")
    )
      return;
    this.component.navigation?.interrupt?.();
    if (this.destroyed || !this.component.visible || !this.element.contains(target)) return;
    lumine.scrollbars.reveal(target);
    const lineHeight =
      parseFloat(target.ownerDocument.defaultView.getComputedStyle(target).lineHeight) || 20;
    target.scrollTop += direction * lineHeight * 3;
  }

  // Inspection results and their kernels are live session objects. Persist
  // only the pane's presence and let the restored session start empty.
  getJupyterKernel() {
    return this.session.kernel || null;
  }
  onDidChangeJupyterKernel(callback) {
    return this.session.onDidChangeCurrentKernel(callback);
  }

  serialize() {
    return { deserializer: "jupyter-inspector/InspectorPane" };
  }

  /**
   * Notify the workspace when this item is destroyed directly.
   *
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.disposer.dispose();
    this.element.remove();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }
}

module.exports = InspectorPane;
