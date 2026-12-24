/**
 * html-dom: the links, meta properties and title read from a lead's website.
 * The input is untrusted HTML, so broken and very deep pages are covered too.
 */
import assert from 'node:assert/strict';
import { parseHtml } from '../../dist/enrichment/html-dom.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}
const links = (html) => [...parseHtml(html).links()].map((l) => [l.href, l.text()]);

test('reads links in page order, with nested link text and decoded attributes', () => {
  assert.deepEqual(links('<a href="/about">About <b>us</b></a><p><a href=/c?x=1&amp;y=2>Contact</a><a>no href</a>'), [
    ['/about', 'About us'],
    ['/c?x=1&y=2', 'Contact'],
  ]);
});

test('ignores links inside comments and scripts, and finds links inside templates', () => {
  assert.deepEqual(links('<!-- <a href=/no>x</a> --><script>"<a href=/no>x</a>"</script><template><a href=/yes>y</a></template>'), [['/yes', 'y']]);
});

test('reads the first matching meta property, and undefined when there is none', () => {
  const page = parseHtml('<meta property="og:site_name" content="Rye &amp; Sons"><meta property="og:site_name" content="Second">');
  assert.equal(page.metaProperty('og:site_name'), 'Rye & Sons');
  assert.equal(page.metaProperty('og:title'), undefined);
});

test('reads the first title, and undefined when the page has none', () => {
  assert.equal(parseHtml('<title>Honeycrust &#8211; बेकरी</title>').title(), 'Honeycrust – बेकरी');
  assert.equal(parseHtml('just text').title(), undefined);
});

test('a page with 50,000 nested tags does not overflow the call stack', () => {
  assert.deepEqual(links(`${'<div>'.repeat(50_000)}<a href="/deep">deep</a>`), [['/deep', 'deep']]);
});

console.log(`\nPassed: ${passed}  Failed: 0`);
