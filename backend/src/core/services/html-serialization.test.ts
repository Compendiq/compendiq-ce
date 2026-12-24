import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import DOMPurify from 'isomorphic-dompurify';
import { innerHtmlOf, outerHtmlOf } from './html-serialization.js';

/**
 * Every expected string is what JSDOM on parse5 8.0.1 returns for the same input (#2221), written out so that the old
 * bytes stay on record without the vulnerable version. Never regenerate one from the helper.
 */
const body = (html: string): HTMLElement => new JSDOM(`<body>${html}</body>`).window.document.body;

const CASES: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
  [
    'attributes in plain HTML, beside brackets in text',
    '<p title="a > b &amp; &lt;c&gt;" data-x=\'say "<hi>"\'>1 &lt; 2 &gt; 1</p>',
    '<p title="a > b &amp; <c>" data-x="say &quot;<hi>&quot;">1 &lt; 2 &gt; 1</p>',
  ],
  [
    'SVG with xlink:href, and HTML inside it',
    '<svg viewBox="0 0 1 1"><a xlink:href="?q=&lt;x&gt;&amp;y" title="a>b">t</a><foreignObject><p title="<">x</p></foreignObject></svg>',
    '<svg viewBox="0 0 1 1"><a xlink:href="?q=<x>&amp;y" title="a>b">t</a><foreignObject><p title="<">x</p></foreignObject></svg>',
  ],
  ['MathML', '<math><mi title="a&lt;b">x</mi></math>', '<math><mi title="a<b">x</mi></math>'],
  [
    'a template, its own attribute and a nested template',
    '<template title="&lt;t&gt;"><p title="a > b">x</p><template><i title="&lt;n&gt;">y</i></template></template>',
    '<template title="<t>"><p title="a > b">x</p><template><i title="<n>">y</i></template></template>',
  ],
  ['an attribute name that holds a quote', '<p a"b="<x>" title="y > z">q</p>', '<p a"b="<x>" title="y > z">q</p>'],
  [
    'tag-like text in style',
    '<style title="a > b">p[t="&lt;x&gt;"] > b { }</style><p title="<">x</p>',
    '<style title="a > b">p[t="&lt;x&gt;"] > b { }</style><p title="<">x</p>',
  ],
  [
    'tag-like text in script',
    '<script data-a="<">if (a<b && "<p t=\\"&gt;\\">") {}</script><p title=">">x</p>',
    '<script data-a="<">if (a<b && "<p t=\\"&gt;\\">") {}</script><p title=">">x</p>',
  ],
  [
    'a tag in a comment',
    '<!-- <p title="&lt;x&gt;"> --><p title="<x>">y</p>',
    '<!-- <p title="&lt;x&gt;"> --><p title="<x>">y</p>',
  ],
  [
    'noscript',
    '<noscript title="<n>"><p title="a > b">x &lt; y</p></noscript>',
    '<noscript title="<n>"><p title="a > b">x &lt; y</p></noscript>',
  ],
  [
    'textarea, whose text is escaped',
    '<textarea title="a > b">="&lt;" <p title="<x>"></textarea>',
    '<textarea title="a > b">="&lt;" &lt;p title="&lt;x&gt;"&gt;</textarea>',
  ],
  [
    'a character reference written as text, beside a bracket',
    '<p title="&amp;lt; < &amp;gt; >">&amp;lt;</p>',
    '<p title="&amp;lt; < &amp;gt; >">&amp;lt;</p>',
  ],
  ['a non-breaking space beside a bracket', '<p title="a&nbsp;<&nbsp;b">c&nbsp;d</p>', '<p title="a&nbsp;<&nbsp;b">c&nbsp;d</p>'],
  [
    'text that reads like the start of a mark',
    '<p title="\uE000l<\uE000g>">\uE000l \uE000g</p>',
    '<p title="\uE000l<\uE000g>">\uE000l \uE000g</p>',
  ],
  [
    'a value and a text of sixteen hex digits',
    '<p title="0123456789abcdef<0123456789abcdef">0123456789abcdef</p>',
    '<p title="0123456789abcdef<0123456789abcdef">0123456789abcdef</p>',
  ],
  // No bracket in any attribute value: what looks like an escaped one is text and stays.
  ['only text that looks like a value', '<p>="&lt;"</p>', '<p>="&lt;"</p>'],
  ['only a style that looks like a value', '<style>a[t="&lt;x"] > b { }</style>', '<style>a[t="&lt;x"] > b { }</style>'],
  [
    'only a code sample that shows a tag',
    '<pre><code>&lt;a href="&lt;url&gt;"&gt;</code></pre>',
    '<pre><code>&lt;a href="&lt;url&gt;"&gt;</code></pre>',
  ],
];

describe('innerHtmlOf (#2221)', () => {
  it.each(CASES)('gives the parse5 8.0 bytes for %s', (_name, input, expected) => {
    expect(innerHtmlOf(body(input))).toBe(expected);
  });

  it('leaves the document it reads unchanged', () => {
    const element = body('<p title="a > b">x</p><template><p title="<">y</p></template>');
    innerHtmlOf(element);
    expect(element.querySelector('p')!.getAttribute('title')).toBe('a > b');
    expect(element.querySelector('template')!.content.querySelector('p')!.getAttribute('title')).toBe('<');
  });

  it('gives the same bytes for an element of the JSDOM version DOMPurify brings', () => {
    const sanitized = DOMPurify.sanitize('<p title="a > b &amp; &lt;c&gt;">1 &lt; 2</p>', { RETURN_DOM: true });
    expect(innerHtmlOf(sanitized)).toBe('<p title="a > b &amp; <c>">1 &lt; 2</p>');
  });
});

describe('outerHtmlOf (#2221)', () => {
  it('covers the attributes of the element itself', () => {
    expect(outerHtmlOf(body('<p title="a > b"><b title="<">x</b></p>').firstElementChild!))
      .toBe('<p title="a > b"><b title="<">x</b></p>');
    expect(outerHtmlOf(body('<img alt="a > b">').firstElementChild!)).toBe('<img alt="a > b">');
  });
});
