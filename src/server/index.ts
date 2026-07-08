import index from "../../index.html";
import {
  addToIndex,
  ConflictError,
  createMemory,
  deleteMemory,
  listMemories,
  listProjects,
  NotFoundError,
  readMemory,
  restoreMemory,
  saveMemory,
  undoDelete,
} from "./memories.ts";
import { listHistory, readHistoryVersion } from "./history.ts";
import {
  createWikiPage,
  createWikiSubject,
  deleteWikiPage,
  listWiki,
  listWikiPages,
  readWikiDoc,
  restoreWikiVersion,
  saveWikiDoc,
  undoDeleteWikiPage,
  wikiHistory,
  wikiHistoryVersion,
} from "./wiki.ts";
import { search } from "./search.ts";
import { subscribe } from "./watch.ts";
import { PathError, PROJECTS_ROOT } from "./paths.ts";
import { denialReason } from "./security.ts";
import type {
  CreateRequest,
  SaveRequest,
  WikiCreatePageRequest,
  WikiCreateSubjectRequest,
  WikiSaveRequest,
} from "../shared/types.ts";

const PORT = Number(process.env.CMM_PORT ?? 4747);

const json = (data: unknown, status = 200) =>
  Response.json(data, { status });

/** 403 Response when a request must be denied (DNS-rebinding / CSRF), else null. */
function securityDenial(req: Request): Response | null {
  const reason = denialReason(req);
  return reason ? json({ error: `forbidden: ${reason}` }, 403) : null;
}

/** Map the "_root" subject sentinel (wiki-root SCHEMA.md) to "". */
function subOf(req: { params: { subject: string } }): string {
  return req.params.subject === "_root" ? "" : req.params.subject;
}

function errorResponse(err: unknown): Response {
  if (err instanceof ConflictError) {
    return json({ ok: false, conflict: true, current: err.current }, 409);
  }
  if (err instanceof NotFoundError) return json({ error: err.message }, 404);
  if (err instanceof PathError) return json({ error: err.message }, 400);
  if (err instanceof URIError) return json({ error: "malformed path encoding" }, 400);
  console.error(err);
  return json({ error: "internal error" }, 500);
}

async function guard(req: Request, fn: () => Promise<Response>): Promise<Response> {
  const denied = securityDenial(req);
  if (denied) return denied;
  try {
    return await fn();
  } catch (err) {
    return errorResponse(err);
  }
}

const server = Bun.serve({
  hostname: "127.0.0.1", // localhost only — this app can read/write ~/.claude
  port: PORT,
  development: process.env.NODE_ENV !== "production" && { hmr: false },
  routes: {
    "/": index,

    "/api/projects": {
      GET: (req) => guard(req, async () => json(await listProjects())),
    },

    "/api/projects/:slug/memories": {
      GET: (req) => guard(req, async () => json(await listMemories(req.params.slug))),
    },

    "/api/memories": {
      POST: (req) =>
        guard(req, async () => {
          const body = (await req.json()) as CreateRequest;
          return json(await createMemory(body), 201);
        }),
    },

    "/api/projects/:slug/memories/:file": {
      GET: (req) =>
        guard(req, async () => json(await readMemory(req.params.slug, decodeURIComponent(req.params.file)))),
      PUT: (req) =>
        guard(req, async () => {
          const payload = (await req.json()) as SaveRequest;
          const result = await saveMemory(req.params.slug, decodeURIComponent(req.params.file), payload);
          return json({ ok: true, ...result });
        }),
      DELETE: (req) =>
        guard(req, async () => {
          await deleteMemory(req.params.slug, decodeURIComponent(req.params.file));
          return json({ ok: true });
        }),
    },

    "/api/projects/:slug/memories/:file/index-line": {
      POST: (req) =>
        guard(req, async () => {
          await addToIndex(req.params.slug, decodeURIComponent(req.params.file));
          return json({ ok: true });
        }),
    },

    "/api/projects/:slug/memories/:file/undo-delete": {
      POST: (req) =>
        guard(req, async () => {
          const result = await undoDelete(req.params.slug, decodeURIComponent(req.params.file));
          return json({ ok: true, ...result });
        }),
    },

    "/api/projects/:slug/memories/:file/history": {
      GET: (req) =>
        guard(req, async () => json(await listHistory(req.params.slug, decodeURIComponent(req.params.file)))),
    },

    "/api/projects/:slug/memories/:file/history/:id": {
      GET: (req) =>
        guard(req, async () => {
          const content = await readHistoryVersion(
            req.params.slug,
            decodeURIComponent(req.params.file),
            req.params.id,
          );
          if (content === null) return json({ error: "not found" }, 404);
          return json({ content });
        }),
      POST: (req) =>
        guard(req, async () => {
          const result = await restoreMemory(
            req.params.slug,
            decodeURIComponent(req.params.file),
            req.params.id,
          );
          return json({ ok: true, ...result });
        }),
    },

    "/api/search": {
      GET: (req) =>
        guard(req, async () => {
          const q = new URL(req.url).searchParams.get("q") ?? "";
          return json(await search(q));
        }),
    },

    // ---------- wiki ----------
    // Subject "_root" addresses the wiki-root SCHEMA.md (maps to subject "").

    "/api/projects/:slug/wiki": {
      GET: (req) => guard(req, async () => json(await listWiki(req.params.slug))),
      POST: (req) =>
        guard(req, async () => {
          const body = (await req.json()) as
            | ({ kind: "page" } & WikiCreatePageRequest)
            | ({ kind: "subject" } & WikiCreateSubjectRequest);
          if (body.kind === "subject") return json(await createWikiSubject(body), 201);
          return json(await createWikiPage(body), 201);
        }),
    },

    "/api/projects/:slug/wiki/:subject/pages": {
      GET: (req) =>
        guard(req, async () => json(await listWikiPages(req.params.slug, req.params.subject))),
    },

    "/api/projects/:slug/wiki/:subject/:file": {
      GET: (req) =>
        guard(req, async () => json(await readWikiDoc(req.params.slug, subOf(req), decodeURIComponent(req.params.file)))),
      PUT: (req) =>
        guard(req, async () => {
          const payload = (await req.json()) as WikiSaveRequest;
          const result = await saveWikiDoc(req.params.slug, subOf(req), decodeURIComponent(req.params.file), payload);
          return json({ ok: true, ...result });
        }),
      DELETE: (req) =>
        guard(req, async () => {
          await deleteWikiPage(req.params.slug, subOf(req), decodeURIComponent(req.params.file));
          return json({ ok: true });
        }),
    },

    "/api/projects/:slug/wiki/:subject/:file/undo-delete": {
      POST: (req) =>
        guard(req, async () => {
          const result = await undoDeleteWikiPage(req.params.slug, subOf(req), decodeURIComponent(req.params.file));
          return json({ ok: true, ...result });
        }),
    },

    "/api/projects/:slug/wiki/:subject/:file/history": {
      GET: (req) =>
        guard(req, async () => json(await wikiHistory(req.params.slug, subOf(req), decodeURIComponent(req.params.file)))),
    },

    "/api/projects/:slug/wiki/:subject/:file/history/:id": {
      GET: (req) =>
        guard(req, async () => {
          const content = await wikiHistoryVersion(
            req.params.slug, subOf(req), decodeURIComponent(req.params.file), req.params.id,
          );
          if (content === null) return json({ error: "not found" }, 404);
          return json({ content });
        }),
      POST: (req) =>
        guard(req, async () => {
          const result = await restoreWikiVersion(
            req.params.slug, subOf(req), decodeURIComponent(req.params.file), req.params.id,
          );
          return json({ ok: true, ...result });
        }),
    },

    "/api/events": {
      GET: (req) => {
        const denied = securityDenial(req);
        if (denied) return denied;
        let cleanup = () => {};
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            const send = (data: unknown) =>
              controller.enqueue(enc.encode(`data: ${JSON.stringify(data)}\n\n`));
            controller.enqueue(enc.encode(": connected\n\n"));
            const unsubscribe = subscribe(send);
            const ping = setInterval(
              () => controller.enqueue(enc.encode(": ping\n\n")),
              25_000,
            );
            cleanup = () => {
              unsubscribe();
              clearInterval(ping);
            };
          },
          cancel() {
            cleanup();
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      },
    },
  },

  fetch() {
    return new Response("Not found", { status: 404 });
  },
});

console.log(`⏺ claude-memory-manager`);
console.log(`  projects root: ${PROJECTS_ROOT}`);
console.log(`  http://127.0.0.1:${server.port}`);
