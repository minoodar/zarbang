(function () {
  'use strict';
  var form = document.getElementById('join-form');
  if (form) { form.addEventListener('submit', function (event) { event.preventDefault(); var message = document.getElementById('form-message'); if (!form.checkValidity()) { message.textContent = 'Please complete each required field with a valid value.'; form.reportValidity(); return; } message.textContent = 'Entries open soon. No information was sent or saved.'; form.reset(); }); }
  var clocks = document.querySelectorAll('[data-end]');
  function tick() { for (var i = 0; i < clocks.length; i++) { var left = new Date(clocks[i].getAttribute('data-end')).getTime() - new Date().getTime(); if (left <= 0 || !isFinite(left)) { clocks[i].textContent = 'Sample period ended'; continue; } var days = Math.floor(left / 86400000); var hours = Math.floor(left % 86400000 / 3600000); var minutes = Math.floor(left % 3600000 / 60000); clocks[i].textContent = days + ' days · ' + hours + ' hours · ' + minutes + ' minutes (sample)'; } }
  if (clocks.length) { tick(); window.setInterval(tick, 60000); }
}());
