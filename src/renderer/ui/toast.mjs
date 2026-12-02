export function createToast(element) {
  let timer;

  function show(message, { error = false } = {}) {
    clearTimeout(timer);
    element.textContent = message;
    element.classList.toggle('is-error', error);
    element.classList.add('show');
    timer = setTimeout(() => element.classList.remove('show'), 2800);
  }

  return show;
}
