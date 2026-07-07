declare module "*.css";

declare module "micromark-extension-wiki-link" {
  import type { Extension } from "micromark-util-types";
  export function syntax(opts?: { aliasDivider?: string }): Extension;
  export function html(opts?: Record<string, unknown>): unknown;
}

declare module "mdast-util-wiki-link" {
  export function fromMarkdown(opts?: {
    permalinks?: string[];
    pageResolver?: (name: string) => string[];
    newClassName?: string;
    wikiLinkClassName?: string;
    hrefTemplate?: (permalink: string) => string;
  }): import("mdast-util-from-markdown").Extension;
  export function toMarkdown(opts?: { aliasDivider?: string }): import("mdast-util-to-markdown").Options;
}
