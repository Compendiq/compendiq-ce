import { randomBytes } from 'node:crypto';

/**
 * The only place that reads HTML serialised by JSDOM (#2221).
 *
 * parse5 8.1 (entities 9) writes `<` and `>` in an attribute value as `&lt;` and `&gt;`; 8.0 wrote them as they are.
 * The strings this backend stores, hashes, compares and sends to Confluence hold the 8.0 form, and a version restore
 * derives them again to match a recorded digest, so both functions return that form. Only attribute values differ
 * between the two: text, raw text, comments and every other escape are the serialiser's own.
 *
 * The escaping they remove is what the HTML Standard itself prescribes on serialisation (whatwg/html#6362) as a measure
 * against mutation XSS, so the output is as safe as on parse5 8.0.1 and not safer.
 *
 * Exact for every parsed HTML document. Three limits:
 * - HTML documents only. In an XML document JSDOM serialises with `w3c-xmlserializer`, which always escaped brackets.
 * - An `is` value given through the options of `createElement` is not an attribute and stays escaped.
 * - Depth. With a bracket in an attribute, `cloneNode` throws a `RangeError` at about twice the nesting depth at which
 *   the parse5 8.0 serialiser failed (in a plain Node 26 process between 3,500 and 4,000 elements against 2,000; the
 *   figures depend on the stack size), where `innerHTML` alone still works.
 */
export function innerHtmlOf(el: Element): string {
  const html = el.innerHTML;
  return MAY_HOLD_ESCAPED_VALUE.test(html) ? withLiteralBrackets(el, html, (copy) => copy.innerHTML) : html;
}

/** {@link innerHtmlOf} with the element's own tags. */
export function outerHtmlOf(el: Element): string {
  const html = el.outerHTML;
  return MAY_HOLD_ESCAPED_VALUE.test(html) ? withLiteralBrackets(el, html, (copy) => copy.outerHTML) : html;
}

/**
 * True for every serialisation that holds an escaped bracket in an attribute value: a value is written `="…"` with
 * each `"` in it escaped. Text can match too, which costs a walk of the tree and changes nothing.
 */
const MAY_HOLD_ESCAPED_VALUE = /="[^"]*&[lg]t;/;

/**
 * Marks each bracket of an attribute value in a copy, serialises the copy and writes the brackets where the marks are.
 * A mark holds a random value absent from `html`, and its first character occurs in it only once, so a mark matches
 * nowhere else, not even across its own edge. A scan of the finished string could not tell a tag from tag-like text in
 * `style`, `script` or a comment.
 */
function withLiteralBrackets(el: Element, html: string, serialise: (copy: Element) => string): string {
  if (bracketAttributes(el).length === 0) return html;
  let nonce: string;
  do nonce = randomBytes(8).toString('hex'); while (html.includes(nonce));
  const lt = `\uE000l${nonce}`;
  const gt = `\uE000g${nonce}`;
  const copy = el.cloneNode(true) as Element;
  for (const attribute of bracketAttributes(copy)) {
    attribute.value = attribute.value.replaceAll('<', lt).replaceAll('>', gt);
  }
  return serialise(copy).replaceAll(lt, '<').replaceAll(gt, '>');
}

const SHOW_ELEMENT = 1;

/** The attributes of `root` and of every element below it, `template` contents included, whose value holds a bracket. */
function bracketAttributes(root: Element): Attr[] {
  const found: Attr[] = [];
  const pending: Node[] = [root];
  const visit = (element: Element): void => {
    for (const attribute of element.attributes) if (/[<>]/.test(attribute.value)) found.push(attribute);
    // An HTML template's children are in its content fragment, which the walk does not enter. An SVG one has none.
    if (element.localName === 'template' && 'content' in element) pending.push((element as HTMLTemplateElement).content);
  };
  visit(root);
  while (pending.length > 0) {
    const walker = root.ownerDocument.createTreeWalker(pending.pop()!, SHOW_ELEMENT);
    while (walker.nextNode()) visit(walker.currentNode as Element);
  }
  return found;
}
