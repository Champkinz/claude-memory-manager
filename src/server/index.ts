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
} from "./memories.ts";
import { listHistory, readHistoryVersion } from "./history.ts";
import { search } from "./search.ts";
import { subscribe } from "./watch.ts";
import { PathError, PROJECTS_ROOT } from "./paths.ts";
import type { CreateRequest, SaveRequest } from "../shared/types.ts";

const PORT = Number(process.env.CMM_PORT ?? 4747);

const json = (data: unknown, status = 200) =>
  Response.json(data, { status });

function errorResponse(err: unknown): Response {
  if (err instanceof ConflictError) {
    return json({ ok: false, conflict: true, current: err.current }, 409);
  }
  if (err instanceof NotFoundError) return json({ error: err.message }, 404);
  if (err instanceof PathError) return json({ error: err.message }, 400);
  console.error(err);
  return json({ error: "internal error" }, 500);
}

async function guard(fn: () => Promise<Response>): Promise<Response> {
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
      GET: () => guard(async () => json(await listProjects())),
    },

    "/api/projects/:slug/memories": {
      GET: (req) => guard(async () => json(await listMemories(req.params.slug))),
    },

    "/api/memories": {
      POST: (req) =>
        guard(async () => {
          const body = (await req.json()) as CreateRequest;
          return json(await createMemory(body), 201);
        }),
    },

    "/api/projects/:slug/memories/:file": {
      GET: (req) =>
        guard(async () => json(await readMemory(req.params.slug, decodeURIComponent(req.params.file)))),
      PUT: (req) =>
        guard(async () => {
          const payload = (await req.json()) as SaveRequest;
          const result = await saveMemory(req.params.slug, decodeURIComponent(req.params.file), payload);
          return json({ ok: true, ...result });
        }),
      DELETE: (req) =>
        guard(async () => {
          await deleteMemory(req.params.slug, decodeURIComponent(req.params.file));
          return json({ ok: true });
        }),
    },

    "/api/projects/:slug/memories/:file/index-line": {
      POST: (req) =>
        guard(async () => {
          await addToIndex(req.params.slug, decodeURIComponent(req.params.file));
          return json({ ok: true });
        }),
    },

    "/api/projects/:slug/memories/:file/history": {
      GET: (req) =>
        guard(async () => json(await listHistory(req.params.slug, decodeURIComponent(req.params.file)))),
    },

    "/api/projects/:slug/memories/:file/history/:id": {
      GET: (req) =>
        guard(async () => {
          const content = await readHistoryVersion(
            req.params.slug,
            decodeURIComponent(req.params.file),
            req.params.id,
          );
          if (content === null) return json({ error: "not found" }, 404);
          return json({ content });
        }),
      POST: (req) =>
        guard(async () => {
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
        guard(async () => {
          const q = new URL(req.url).searchParams.get("q") ?? "";
          return json(await search(q));
        }),
    },

    "/api/events": {
      GET: () => {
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
