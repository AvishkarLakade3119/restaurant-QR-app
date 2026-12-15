/* Starts the staff portal: restores an existing sign-in or shows the login form. */
(function () {
  'use strict';
  const A = window.Admin;
  A.start().catch((e) => {
    if (e && e.status && e.status !== 401) {
      UI.mount(
        document.getElementById('root'),
        UI.h(
          'div',
          { class: 'empty' },
          UI.h('p', { class: 'bold' }, 'Could not load the staff portal'),
          UI.h('p', null, e.message),
          UI.h('button', { class: 'btn primary', onclick: () => location.reload() }, 'Try again')
        )
      );
      return;
    }
    A.showLogin();
  });
})();
