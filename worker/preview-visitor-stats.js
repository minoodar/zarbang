'use strict';
// Preview stand-in for visitor-stats.js, served only by the preview Worker at the public path.
//
// The shipped script sends a heartbeat to the public statistics endpoints, and the preview Worker deliberately exposes
// none of them: a preview database has no visitor table and no write route. Instead of loading the real script and
// letting it fail on every interval, this stub removes the statistics widget from the page. It makes no request of any
// kind, and production keeps the original script untouched.
(function () {
  function hide() {
    var widget = document.querySelector('.visitor-stats');
    if (widget) widget.hidden = true;
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') hide();
  else document.addEventListener('DOMContentLoaded', hide);
}());
