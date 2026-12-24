/**
 * The three DOM lookups the website profile enricher needs, on top of parse5
 * (the WHATWG-compliant HTML parser): links, `<meta property>` values and the
 * page title.
 *
 * The HTML comes from other people's websites, so every walk here is iterative.
 * A page with tens of thousands of nested tags costs time in proportion to its
 * size and cannot overflow the call stack.
 */

import { parse, type DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

function childrenOf(node: Node): Node[] {
  // A <template> keeps its children in a separate fragment.
  if ('content' in node) return node.content.childNodes;
  return 'childNodes' in node ? node.childNodes : [];
}

/** Every node under `root`, in document order. */
function* descendants(root: Node): Generator<Node> {
  const stack = [...childrenOf(root)].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    yield node;
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

function attribute(el: Element, name: string): string | undefined {
  return el.attrs.filter((a) => a.name === name).at(-1)?.value;
}

function textOf(el: Element): string {
  let text = '';
  for (const node of descendants(el)) if ('value' in node) text += node.value;
  return text;
}

export interface HtmlLink {
  href: string;
  /** Link text, read only when asked for. */
  text(): string;
}

export interface HtmlPage {
  /** `<a href>` elements in document order. */
  links(): Generator<HtmlLink>;
  /** `content` of the first `<meta property="…">` with this property. */
  metaProperty(property: string): string | undefined;
  /** Text of the first `<title>`. */
  title(): string | undefined;
}

export function parseHtml(html: string): HtmlPage {
  const document = parse(html);

  function* elements(tagName: string): Generator<Element> {
    for (const node of descendants(document)) {
      if ('tagName' in node && node.tagName === tagName) yield node;
    }
  }

  return {
    *links() {
      for (const el of elements('a')) {
        const href = attribute(el, 'href');
        if (href !== undefined) yield { href, text: () => textOf(el) };
      }
    },
    metaProperty(property) {
      for (const el of elements('meta')) {
        if (attribute(el, 'property') === property) return attribute(el, 'content');
      }
      return undefined;
    },
    title() {
      for (const el of elements('title')) return textOf(el);
      return undefined;
    },
  };
}
