/**
 * The one HTML escaper for the warehouse and Studio views.  Safe for
 * element text and for attribute values in either quote.
 */

const HtmlEscape = {
  text(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { HtmlEscape };
}
