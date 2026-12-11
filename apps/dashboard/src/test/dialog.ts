/**
 * jsdom (24) has the <dialog> element but not showModal()/close(). This adds
 * the minimum the Modal component relies on, so tests exercise the real
 * component instead of a mock of it. Real browsers also trap focus, make the
 * page inert and close on Esc; those are browser behaviour, not ours, and are
 * not simulated here.
 */
export function installDialogPolyfill() {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & {
    showModal?: () => void;
    close?: () => void;
  };
  if (typeof proto.showModal !== 'function') {
    proto.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
  }
  if (typeof proto.close !== 'function') {
    proto.close = function close(this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      // Queued, as in browsers: the event arrives after close() has returned.
      setTimeout(() => this.dispatchEvent(new window.Event('close')), 0);
    };
  }
}
