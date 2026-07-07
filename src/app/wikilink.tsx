/**
 * MDXEditor plugin for Obsidian-style [[wikilinks]].
 *
 * - micromark/mdast extensions parse and serialize `[[target]]` / `[[target|alias]]`
 * - a Lexical DecoratorNode renders each link as a clickable chip with a
 *   hover preview, resolved against the current project's memory list
 * - a TextNode transform converts `[[...]]` typed live in the editor into a
 *   chip (also prevents `[[` from being escaped to `\[\[` on save)
 */
import {
  addExportVisitor$,
  addImportVisitor$,
  addLexicalNode$,
  addMdastExtension$,
  addSyntaxExtension$,
  addToMarkdownExtension$,
  createRootEditorSubscription$,
  realmPlugin,
  type LexicalExportVisitor,
  type MdastImportVisitor,
} from "@mdxeditor/editor";
import { syntax as wikiLinkSyntax } from "micromark-extension-wiki-link";
// eslint-disable-next-line import/no-named-as-default-member
import * as wikiLinkMdast from "mdast-util-wiki-link";
import {
  $applyNodeReplacement,
  DecoratorNode,
  TextNode,
  type DOMExportOutput,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { createContext, useContext, useState, type JSX } from "react";
import type { MemorySummary } from "../shared/types.ts";

// ---------- resolution context (provided by EditorPane) ----------

export interface WikiLinkResolution {
  memories: MemorySummary[];
  navigate: (slug: string, file: string) => void;
  slug: string;
}

export const WikiLinkContext = createContext<WikiLinkResolution | null>(null);

function resolveTarget(target: string, memories: MemorySummary[]): MemorySummary | null {
  const t = target.trim().toLowerCase();
  if (!t) return null;
  // Exact matches only (name, filename with or without .md). A loose substring
  // match would resolve links to unrelated memories and render a false "valid"
  // chip that navigates to the wrong document, so it's deliberately omitted.
  return (
    memories.find((m) => m.name.toLowerCase() === t) ??
    memories.find((m) => m.file.toLowerCase() === t) ??
    memories.find((m) => m.file.replace(/\.md$/, "").toLowerCase() === t) ??
    null
  );
}

// ---------- chip component ----------

function WikiLinkChip({ target, alias }: { target: string; alias?: string }) {
  const ctx = useContext(WikiLinkContext);
  const [hover, setHover] = useState(false);
  const resolved = ctx ? resolveTarget(target, ctx.memories) : null;
  const label = alias || target;
  return (
    <span
      className={`wikilink${resolved ? "" : " missing"}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={(e) => {
        e.stopPropagation();
        if (resolved && ctx) ctx.navigate(ctx.slug, resolved.file);
      }}
      title={resolved ? undefined : `no memory named “${target}” in this project`}
    >
      ⟦{label}⟧
      {hover && resolved && (
        <span className="wikilink-pop" onClick={(e) => e.stopPropagation()}>
          <span className="t">{resolved.name}</span>
          <span className="d">{resolved.description || resolved.file}</span>
        </span>
      )}
    </span>
  );
}

// ---------- lexical node ----------

type SerializedWikiLinkNode = Spread<
  { target: string; alias?: string; type: "wikiLink"; version: 1 },
  SerializedLexicalNode
>;

export class WikiLinkNode extends DecoratorNode<JSX.Element> {
  __target: string;
  __alias?: string;

  static getType(): string {
    return "wikiLink";
  }

  static clone(node: WikiLinkNode): WikiLinkNode {
    return new WikiLinkNode(node.__target, node.__alias, node.__key);
  }

  constructor(target: string, alias?: string, key?: NodeKey) {
    super(key);
    this.__target = target;
    this.__alias = alias;
  }

  static importJSON(json: SerializedWikiLinkNode): WikiLinkNode {
    return $createWikiLinkNode(json.target, json.alias);
  }

  exportJSON(): SerializedWikiLinkNode {
    return { type: "wikiLink", version: 1, target: this.__target, alias: this.__alias };
  }

  exportDOM(): DOMExportOutput {
    const el = document.createElement("span");
    el.textContent = `[[${this.__target}]]`;
    return { element: el };
  }

  createDOM(): HTMLElement {
    return document.createElement("span");
  }

  updateDOM(): false {
    return false;
  }

  getTarget(): string {
    return this.__target;
  }

  getAlias(): string | undefined {
    return this.__alias;
  }

  getTextContent(): string {
    return `[[${this.__target}${this.__alias ? `|${this.__alias}` : ""}]]`;
  }

  isInline(): true {
    return true;
  }

  isKeyboardSelectable(): boolean {
    return true;
  }

  decorate(): JSX.Element {
    return <WikiLinkChip target={this.__target} alias={this.__alias} />;
  }
}

export function $createWikiLinkNode(target: string, alias?: string): WikiLinkNode {
  return $applyNodeReplacement(new WikiLinkNode(target, alias));
}

export function $isWikiLinkNode(node: LexicalNode | null | undefined): node is WikiLinkNode {
  return node instanceof WikiLinkNode;
}

// ---------- mdast <-> lexical visitors ----------

interface WikiLinkMdastNode {
  type: "wikiLink";
  value: string;
  data?: { alias?: string | null };
}

const WikiLinkImportVisitor: MdastImportVisitor<never> = {
  testNode: "wikiLink",
  visitNode({ mdastNode, actions }) {
    const node = mdastNode as unknown as WikiLinkMdastNode;
    const alias =
      node.data?.alias && node.data.alias !== node.value ? node.data.alias : undefined;
    actions.addAndStepInto($createWikiLinkNode(node.value, alias));
  },
};

const WikiLinkExportVisitor: LexicalExportVisitor<WikiLinkNode, never> = {
  testLexicalNode: $isWikiLinkNode,
  visitLexicalNode({ lexicalNode, actions }) {
    actions.addAndStepInto(
      "wikiLink",
      {
        value: lexicalNode.getTarget(),
        data: { alias: lexicalNode.getAlias() ?? lexicalNode.getTarget() },
      },
      false,
    );
  },
};

// ---------- live typing transform: [[target]] / [[target|alias]] ----------

const WIKILINK_RE = /\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/;

function wikiLinkTextTransform(node: TextNode): void {
  if (!node.isSimpleText()) return;
  const text = node.getTextContent();
  const match = WIKILINK_RE.exec(text);
  if (!match || match.index === undefined) return;
  const start = match.index;
  const end = start + match[0].length;

  let targetNode: TextNode;
  if (start === 0) {
    [targetNode] = node.splitText(end) as [TextNode];
  } else {
    [, targetNode] = node.splitText(start, end) as [TextNode, TextNode];
  }
  if (!targetNode) return;
  const link = $createWikiLinkNode(match[1]!.trim(), match[2]?.trim());
  targetNode.replace(link);
  link.selectNext(0, 0);
}

// ---------- the plugin ----------

export const wikiLinkPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addSyntaxExtension$]: [wikiLinkSyntax({ aliasDivider: "|" })],
      [addMdastExtension$]: [wikiLinkMdast.fromMarkdown()],
      [addToMarkdownExtension$]: [wikiLinkMdast.toMarkdown({ aliasDivider: "|" })],
      [addImportVisitor$]: [WikiLinkImportVisitor],
      [addExportVisitor$]: [WikiLinkExportVisitor],
      [addLexicalNode$]: [WikiLinkNode],
      [createRootEditorSubscription$]: [
        (editor: LexicalEditor) => editor.registerNodeTransform(TextNode, wikiLinkTextTransform),
      ],
    });
  },
});
