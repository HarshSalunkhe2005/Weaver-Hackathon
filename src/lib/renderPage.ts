/**
 * Fetches a target page and prepares it to be embedded, visually intact, in a
 * sandboxed iframe as the picker's clicking surface.
 *
 * Safety model: the iframe uses `sandbox="allow-same-origin"` and nothing
 * else, so none of the page's JavaScript ever runs. That sandbox is the real
 * boundary; the cleanup here is defense in depth:
 *   - scripts, comments, inline `on*` handlers and `javascript:` links are removed
 *   - meta refresh, CSP meta tags, nested iframes and plugin embeds are removed
 *   - a `<base>` pointing at the page's final URL makes relative assets resolve
 *     to the real site, and a no-referrer policy keeps Weaver's address out of
 *     the third-party requests the preview makes
 *
 * Known limitation: pages that build their content with client-side JavaScript
 * look incomplete here, because scripts are deliberately never executed.
 */
import { defaultTreeAdapter as tree, html, parse, serialize, type DefaultTreeAdapterTypes as T } from "parse5";
import { decodeHtml, safeFetch, type SafeFetchOptions } from "@/lib/net";

export interface RenderablePage {
  title: string;
  html: string;
  url: string;
  size: number;
}

// noscript content is parsed as markup, so what is inside it gets cleaned as well.
const PARSER = { scriptingEnabled: false };
const REMOVED_TAGS = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "base"]);
const REMOVED_HTTP_EQUIV = new Set(["refresh", "content-security-policy"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href"]);

function attr(el: T.Element, name: string): string {
  return el.attrs.find((a) => a.name === name)?.value.trim().toLowerCase() ?? "";
}

function isUnwanted(node: T.ChildNode): boolean {
  if (tree.isCommentNode(node)) return true;
  if (!tree.isElementNode(node)) return false;
  if (REMOVED_TAGS.has(node.tagName)) return true;
  return node.tagName === "meta" && (REMOVED_HTTP_EQUIV.has(attr(node, "http-equiv")) || attr(node, "name") === "referrer");
}

/** Every node below `root` in document order. Uses its own stack, so deep nesting cannot overflow the call stack. */
function* walk(root: T.ParentNode): Generator<T.ChildNode> {
  const stack: T.ChildNode[] = [...root.childNodes].reverse();
  for (let node = stack.pop(); node; node = stack.pop()) {
    yield node;
    if (!tree.isElementNode(node)) continue;
    const children = "content" in node ? (node as T.Template).content.childNodes : node.childNodes;
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
}

function dropUnwanted(parent: T.ParentNode): void {
  parent.childNodes = parent.childNodes.filter((child) => !isUnwanted(child));
}

export function sanitizeHtml(rawHtml: string, baseUrl: string): { title: string; html: string } {
  const doc = parse(rawHtml, PARSER);
  let title: string | undefined;
  let head: T.Element | undefined;

  dropUnwanted(doc);
  for (const node of walk(doc)) {
    if (!tree.isElementNode(node)) continue;
    dropUnwanted("content" in node ? (node as T.Template).content : node);

    node.attrs = node.attrs.filter((a) => {
      const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
      if (/^on/i.test(name)) return false;
      return !(URL_ATTRS.has(name) && /^\s*(javascript|vbscript):/i.test(a.value));
    });

    if (node.tagName === "head") head ??= node;
    if (node.tagName === "title") {
      title ??= node.childNodes.map((c) => (tree.isTextNode(c) ? c.value : "")).join("").replace(/\s+/g, " ").trim();
    }
  }

  // Attribute values are set on the tree, never string-concatenated.
  if (head) {
    const base = tree.createElement("base", html.NS.HTML, [{ name: "href", value: baseUrl }]);
    const referrer = tree.createElement("meta", html.NS.HTML, [
      { name: "name", value: "referrer" },
      { name: "content", value: "no-referrer" },
    ]);
    head.childNodes.unshift(base, referrer);
  }

  return { title: title || baseUrl, html: serialize(doc, PARSER) };
}

export async function fetchRenderablePage(url: string, opts?: SafeFetchOptions): Promise<RenderablePage> {
  const { finalUrl, contentType, bytes } = await safeFetch(url, opts);
  const page = sanitizeHtml(decodeHtml(bytes, contentType), finalUrl);
  return { ...page, url: finalUrl, size: bytes.byteLength };
}
