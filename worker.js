// OP proxy registry relay for Cloudflare Workers.
//
// Stateless: no KV, no D1, no cache. It only forwards authenticated node
// registrations to the main OP server, which owns all proxy state.
//
// Paste this file into the Worker editor and replace UPSTREAM with the public
// address of the main OP registry listener (REGISTRY_PORT, default 8080).
// On the main OP server run `./start flare`; it starts the registry listener,
// opens a Cloudflare quick tunnel, and prints the exact UPSTREAM line to paste
// here. The https://*.trycloudflare.com hostname changes each time flare starts.
// Example: const UPSTREAM = "https://example-words.trycloudflare.com";
// or:      const UPSTREAM = "http://203.0.113.10:8080";
const UPSTREAM = "http://YOUR_MAIN_OP_HOST:8080";

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/" || path === "/health") {
      return json({ ok: true, service: "op-registry-relay" });
    }
    if (path !== "/register" && path !== "/unregister") {
      return json({ error: "not found" }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: "method not allowed" }, 405);
    }

    const auth = request.headers.get("Authorization") || "";
    if (!/^Bearer\s+\S+$/.test(auth)) {
      return json({ error: "unauthorized" }, 401);
    }

    const body = await request.text();
    if (body.length === 0 || body.length > 4096) {
      return json({ error: "bad body" }, 400);
    }

    if (UPSTREAM.includes("YOUR_MAIN_OP_HOST")) {
      return json({ error: "UPSTREAM is not configured" }, 500);
    }
    let target;
    try {
      target = new URL(UPSTREAM);
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        throw new Error("bad protocol");
      }
    } catch (_) {
      return json({ error: "UPSTREAM is not configured" }, 500);
    }
    target.pathname = path;
    target.search = "";

    let res;
    try {
      res = await fetch(target.toString(), {
        method: "POST",
        headers: {
          Authorization: auth,
          "Content-Type": "application/json",
        },
        body,
      });
    } catch (_) {
      return json({ error: "upstream unreachable" }, 502);
    }

    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  },
};
