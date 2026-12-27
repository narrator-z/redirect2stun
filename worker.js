export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const hostname = url.hostname.toLowerCase();
      const pathname = url.pathname;
      const search = url.search;

      // 检查必要环境变量
      if (!env.MAIN_DOMAIN_A) return new Response("Missing env: MAIN_DOMAIN_A", { status: 500 });
      if (!env.MAIN_DOMAIN_B) return new Response("Missing env: MAIN_DOMAIN_B", { status: 500 });
      if (!env.DEFAULT_V6_PORT) return new Response("Missing env: DEFAULT_V6_PORT", { status: 500 });
      if (!env.AUTH_SECRET) return new Response("Missing env: AUTH_SECRET", { status: 500 });
      if (!env.STUN_HTTPS) return new Response("Missing KV binding: STUN_HTTPS", { status: 500 });

      // --- 1. 处理 Webhook ---
      if (request.method === "POST" && pathname === "/update-port") {
        try {
          const { port, secret } = await request.json();
          if (secret !== env.AUTH_SECRET) return new Response("Unauthorized", { status: 401 });
          await env.STUN_HTTPS.put("GLOBAL_V4_PORT", String(port));
          return new Response("Port Updated");
        } catch (e) {
          return new Response("Error", { status: 400 });
        }
      }

      // --- 1.5 免密但经控制面健康自检的 STUN 端口自同步 (并发探测兼容双栈解析) ---
      if (request.method === "POST" && pathname === "/sync-stun-port") {
        const revHdr = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Rev": "sync-clean" };
        try {
          const body = await request.json();
          const p = Number(body && body.port);
          if (!Number.isInteger(p) || p < 1024 || p > 65535) {
            return new Response("bad port", { status: 400, headers: revHdr });
          }
          const mb = String(env.MAIN_DOMAIN_B || "").toLowerCase();
          const controllers = new Set();
          const details = [];
          const healthy = await new Promise((resolve) => {
            let found = false, finished = 0;
            const total = 8;
            const done = (ok) => {
              if (found) return;
              if (ok) {
                found = true;
                for (const c of controllers) { try { c.abort(); } catch (_) {} }
                controllers.clear();
                resolve(true);
              } else {
                finished++;
                if (finished >= total) resolve(false);
              }
            };
            for (let i = 0; i < total; i++) {
              const ctrl = new AbortController();
              controllers.add(ctrl);
              const tm = setTimeout(() => ctrl.abort(), 3500);
              fetch("https://aav3." + mb + ":" + p + "/api/control/healthz?_s=" + Date.now() + "_" + i, {
                headers: { "User-Agent": "stun-port-sync" },
                redirect: "manual",
                signal: ctrl.signal,
              }).then(async (r) => {
                clearTimeout(tm);
                controllers.delete(ctrl);
                if (r.status !== 200) { if (details.length < 8) details.push("HTTP " + r.status); return done(false); }
                const txt = await r.text();
                if (details.length < 8) details.push("200 " + txt.slice(0, 50));
                done(txt.includes("aa-control-plane"));
              }).catch((e) => {
                clearTimeout(tm);
                controllers.delete(ctrl);
                if (details.length < 8) details.push("ERR " + String(e));
                done(false);
              });
            }
            setTimeout(() => { if (!found) resolve(false); }, 6500);
          });
          if (!healthy) return new Response(JSON.stringify({ error: "candidate port not verified", details }), { status: 409, headers: { ...revHdr, "Content-Type": "application/json" } });
          await env.STUN_HTTPS.put("GLOBAL_V4_PORT", String(p));
          return new Response("Synced", { status: 200, headers: revHdr });
        } catch (_) {
          return new Response("Error", { status: 400, headers: revHdr });
        }
      }

      // --- 2. 获取目标端口 ---
      const clientIP = request.headers.get("cf-connecting-ip") || "";
      const isV6 = clientIP.includes(":");
      const targetPort = isV6
        ? env.DEFAULT_V6_PORT
        : await env.STUN_HTTPS.get("GLOBAL_V4_PORT");

      if (!targetPort) {
        return new Response("V4 Port not found. Check Lucky status.", { status: 503 });
      }

      // --- 3. 域名转换逻辑 ---
      const MAIN_DOMAIN_A = env.MAIN_DOMAIN_A.toLowerCase();
      const MAIN_DOMAIN_B = env.MAIN_DOMAIN_B.toLowerCase();
      let targetHost = MAIN_DOMAIN_B;
      if (hostname !== MAIN_DOMAIN_A && hostname.endsWith(`.${MAIN_DOMAIN_A}`)) {
        const subdomain = hostname.slice(0, -(MAIN_DOMAIN_A.length + 1));
        targetHost = `${subdomain}.${MAIN_DOMAIN_B}`;
      }
      const targetUrl = new URL(`https://${targetHost}:${targetPort}${pathname}${search}`);

      // --- 4. 响应头 (强制不缓存) ---
      const commonHeaders = {
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
        "Vary": "cf-connecting-ip",
        "Access-Control-Allow-Origin": "*",
      };

      // --- 5. WebSocket (wss://) 双向桥接透传 ---
      const upgradeHeader = request.headers.get("Upgrade");
      if (upgradeHeader && upgradeHeader.toLowerCase() === "websocket") {
        const proxyHeaders = new Headers();
        proxyHeaders.set("Upgrade", "websocket");
        proxyHeaders.set("Connection", "Upgrade");
        proxyHeaders.set("Sec-WebSocket-Version", request.headers.get("Sec-WebSocket-Version") || "13");
        proxyHeaders.set("User-Agent", request.headers.get("User-Agent") || "Mozilla/5.0");
        const authHeader = request.headers.get("Authorization");
        if (authHeader) proxyHeaders.set("Authorization", authHeader);
        const subProto = request.headers.get("Sec-WebSocket-Protocol");
        if (subProto) proxyHeaders.set("Sec-WebSocket-Protocol", subProto);
        proxyHeaders.set("X-Forwarded-Host", hostname);
        proxyHeaders.set("X-Forwarded-Proto", "https");
        if (clientIP) {
          proxyHeaders.set("X-Forwarded-For", clientIP);
        }

        let upstreamResponse = null;
        const wsHop = Math.max(0, parseInt(request.headers.get("x-stun-ws-hop") || "0", 10) || 0);
        {
          const headers = new Headers(proxyHeaders);
          const keyBytes = crypto.getRandomValues(new Uint8Array(16));
          headers.set("Sec-WebSocket-Key", btoa(String.fromCharCode(...keyBytes)));
          const wsCtrl = new AbortController();
          const wsTimer = setTimeout(() => wsCtrl.abort("upstream_timeout"), 2200);
          try {
            const resp = await fetch(targetUrl.toString(), {
              method: "GET",
              headers,
              redirect: "manual",
              signal: wsCtrl.signal,
            });
            clearTimeout(wsTimer);
            if (resp && resp.webSocket) upstreamResponse = resp;
          } catch (_) {
            clearTimeout(wsTimer);
          }
        }
        // If this Worker invocation's origin path is bad (e.g. resolved IPv6 on an IPv4-only STUN port),
        // delegate to a fresh Worker invocation via loopback hop (bounded depth, hard 2.4s per hop budget).
        if (!upstreamResponse && wsHop < 3) {
          const hopHeaders = new Headers();
          hopHeaders.set("Upgrade", "websocket");
          hopHeaders.set("Connection", "Upgrade");
          hopHeaders.set("Sec-WebSocket-Version", "13");
          const auth = request.headers.get("Authorization");
          if (auth) hopHeaders.set("Authorization", auth);
          hopHeaders.set("User-Agent", request.headers.get("User-Agent") || "Mozilla/5.0");
          hopHeaders.set("x-stun-ws-hop", String(wsHop + 1));
          const keyBytes = crypto.getRandomValues(new Uint8Array(16));
          hopHeaders.set("Sec-WebSocket-Key", btoa(String.fromCharCode(...keyBytes)));
          const hc = new AbortController();
          const ht = setTimeout(() => hc.abort("hop_timeout"), 2400);
          try {
            const r = await fetch("https://" + hostname + pathname + search, {
              method: "GET",
              headers: hopHeaders,
              redirect: "manual",
              signal: hc.signal,
            });
            clearTimeout(ht);
            if (r && r.webSocket) upstreamResponse = r;
          } catch (_) {
            clearTimeout(ht);
          }
        }
        if (!upstreamResponse) {
          return new Response(
            JSON.stringify({ error: "ws_proxy_failed", hop: wsHop }),
            { status: 504, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "X-Worker-Rev": "ws-hop-v1" } }
          );
        }

        const upstreamWs = upstreamResponse.webSocket;
        if (!upstreamWs) {
          return upstreamResponse;
        }

        upstreamWs.accept();
        const [clientWs, serverWs] = Object.values(new WebSocketPair());
        serverWs.accept();

        const pendingToUpstream = [];
        let upstreamReady = true;

        serverWs.addEventListener("message", (event) => {
          if (upstreamReady) {
            try {
              upstreamWs.send(event.data);
              return;
            } catch (_) {
              upstreamReady = false;
            }
          }
          pendingToUpstream.push(event.data);
        });

        upstreamWs.addEventListener("message", (event) => {
          try {
            serverWs.send(event.data);
          } catch (_) {}
        });

        let closed = false;
        const closeBoth = (code, reason) => {
          if (closed) return;
          closed = true;
          const safeCode = code && code >= 1000 && code !== 1005 && code !== 1006 ? code : 1000;
          try { serverWs.close(safeCode, reason || ""); } catch (_) {}
          try { upstreamWs.close(safeCode, reason || ""); } catch (_) {}
        };

        serverWs.addEventListener("close", (e) => closeBoth(e.code, e.reason));
        upstreamWs.addEventListener("close", (e) => closeBoth(e.code, e.reason));
        serverWs.addEventListener("error", () => closeBoth(1011, "client error"));
        upstreamWs.addEventListener("error", () => closeBoth(1011, "upstream error"));

        while (pendingToUpstream.length > 0 && upstreamReady) {
          const item = pendingToUpstream.shift();
          try {
            upstreamWs.send(item);
          } catch (_) {
            upstreamReady = false;
          }
        }

        const responseHeaders = new Headers();
        const protocol = upstreamResponse.headers.get("Sec-WebSocket-Protocol");
        if (protocol) {
          responseHeaders.set("Sec-WebSocket-Protocol", protocol);
        }
        responseHeaders.set("Access-Control-Allow-Origin", "*");
        responseHeaders.set("X-Worker-Rev", "ws-hop-v1");

        return new Response(null, {
          status: 101,
          webSocket: clientWs,
          headers: responseHeaders,
        });
      }

      // --- 5.5 API 或带 Authorization 的请求反向代理透传 (避免 307 跨源丢弃 Auth 头) ---
      const hasAuth = request.headers.has("Authorization");
      if (pathname.startsWith("/api/") || hasAuth) {
        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: {
              ...commonHeaders,
              "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
              "Access-Control-Allow-Headers": request.headers.get("Access-Control-Request-Headers") || "*",
              "Access-Control-Max-Age": "86400",
            },
          });
        }

        const proxyHeaders = new Headers(request.headers);
        proxyHeaders.delete("Host");
        proxyHeaders.delete("Content-Length");
        proxyHeaders.set("X-Forwarded-Host", hostname);
        proxyHeaders.set("X-Forwarded-Proto", "https");
        if (clientIP) {
          proxyHeaders.set("X-Forwarded-For", clientIP);
        }

        proxyHeaders.set("Connection", "close");
        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        const bodyBuf = hasBody ? await request.arrayBuffer() : undefined;
        let upstreamResponse = null;
        let lastErr = null;

        for (let a = 0; a < 4; a++) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort("upstream_timeout"), 6000);
          try {
            upstreamResponse = await fetch(targetUrl.toString(), {
              method: request.method,
              headers: proxyHeaders,
              body: hasBody ? bodyBuf : undefined,
              duplex: hasBody ? "half" : undefined,
              redirect: "manual",
              signal: controller.signal,
            });
            clearTimeout(timer);
            break;
          } catch (err) {
            clearTimeout(timer);
            lastErr = err;
            upstreamResponse = null;
          }
        }

        if (!upstreamResponse) {
          console.error("PROXY_FAIL", {
            hostname,
            pathname,
            targetUrl: targetUrl.toString(),
            isV6,
            err: String(lastErr),
          });
          return new Response(
            JSON.stringify({
              error: "upstream_proxy_failed",
              target: `${targetHost}:${targetPort}`,
              detail: String(lastErr),
            }),
            {
              status: 504,
              headers: {
                ...commonHeaders,
                "Content-Type": "application/json",
              },
            }
          );
        }

        const responseHeaders = new Headers(upstreamResponse.headers);
        responseHeaders.set("Access-Control-Allow-Origin", "*");
        Object.entries(commonHeaders).forEach(([k, v]) => {
          if (!responseHeaders.has(k)) responseHeaders.set(k, v);
        });

        return new Response(upstreamResponse.body, {
          status: upstreamResponse.status,
          statusText: upstreamResponse.statusText,
          headers: responseHeaders,
        });
      }

      // --- 6. 其他普通 HTTP/HTTPS 请求保持 307 跳转 ---
      return new Response(null, {
        status: 307,
        headers: {
          ...commonHeaders,
          "Location": targetUrl.href,
        },
      });
    } catch (e) {
      console.error("WORKER_ERROR", { message: e.message, stack: e.stack });
      return new Response(`Worker Error: ${e.message}`, { status: 500 });
    }
  },
};
