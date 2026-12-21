// One pending or visible hint per window. A late leave from another target
// must not dismiss the current hint. Geometry belongs to the individual view.
export function createHints() {
  let owner, timer;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  function dismiss() {
    const previous = owner;
    owner = null;
    cancel();
    previous?.hide();
  }
  document.addEventListener("keydown", event => { if (event.key === "Escape") dismiss(); });
  return {
    show(node, hide, render, delay) {
      dismiss();
      owner = {node, hide};
      if (delay == null) render();
      else timer = setTimeout(() => {
        timer = undefined;
        if (!node.isConnected) dismiss();
        else render();
      }, delay);
    },
    release(hide) {
      if (owner?.hide !== hide) return;
      owner = null;
      cancel();
    },
    prune() { if (owner && !owner.node.isConnected) dismiss(); },
  };
}
