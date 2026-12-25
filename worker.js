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

      if (pathname === "/__diag_stun_probe") {
        const out = [];
        const targetPortProbe = await env.STUN_HTTPS.get("GLOBAL_V4_PORT");
        const targetHostProbe = "aav3." + env.MAIN_DOMAIN_B;
        for (const v of ["api_plain", "mesh_no_upgrade", "ws_manual", "ws_follow_no_xfh"]) {
          const st = [], ts = [];
          for (let i = 0; i < 5; i++) {
            const t0 = Date.now();
            const c = new AbortController();
            const tm = setTimeout(() => c.abort("to"), 5000);
            try {
              const h = new Headers();
              h.set("User-Agent", "stun-diag");
              if (v !== "api_plain") {
                h.set("Upgrade", "websocket");
                h.set("Connection", "Upgrade");
                h.set("Sec-WebSocket-Key", btoa(crypto.randomUUID()).replace(/[^A-Za-z0-9+/]/g, "").slice(0, 22) + "==");
                h.set("Sec-WebSocket-Version", "13");
              }
              if (v !== "mesh_no_upgrade" && v !== "api_plain") { /* ws headers set above */ }
              if (v !== "ws_follow_no_xfh") h.set("X-Forwarded-Host", hostname);
              if (v !== "ws_follow_no_xfh") h.set("X-Forwarded-Proto", "https");
              const p = v === "api_plain" ? "/api/control/healthz" : "/mesh";
              const r = await fetch("https://" + targetHostProbe + ":" + targetPortProbe + p, {
                method: "GET", headers: h,
                redirect: v === "ws_follow_no_xfh" ? "follow" : "manual",
                signal: c.signal
              });
              clearTimeout(tm);
              st.push(r.status + (r.webSocket ? "+ws" : "") + (r.headers.get("location") ? "->"+r.headers.get("location").slice(0,40) : ""));
              ts.push(Date.now() - t0);
            } catch (e) {
              clearTimeout(tm);
              st.push("ERR:" + String(e)); ts.push(Date.now() - t0);
            }
          }
          out.push({ v, st, ts });
        }
        return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json" } });
      }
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
        const proxyHeaders = new Headers(request.headers);
        proxyHeaders.delete("Host");
        proxyHeaders.delete("Sec-WebSocket-Extensions");
        proxyHeaders.set("X-Forwarded-Host", hostname);
        proxyHeaders.set("X-Forwarded-Proto", "https");
        if (clientIP) {
          proxyHeaders.set("X-Forwarded-For", clientIP);
        }

        let upstreamResponse = null;
        let wsLastErr = null;
        let wsAttempts = 0;
        const wsMaxAttempts = 6;
        for (let a = 0; a < wsMaxAttempts; a++) {
          wsAttempts++;
          const wsCtrl = new AbortController();
          const wsTimer = setTimeout(() => wsCtrl.abort("upstream_timeout"), 5000);
          try {
            const overrideHost = a === 0 ? targetHost : ("cb" + Date.now().toString(36) + a + Math.floor(Math.random() * 1e6).toString(36) + "." + MAIN_DOMAIN_B);
            upstreamResponse = await fetch(targetUrl.toString(), {
              method: request.method,
              headers: proxyHeaders,
              cf: { resolveOverride: overrideHost },
              signal: wsCtrl.signal,
            });
            clearTimeout(wsTimer);
            break;
          } catch (err) {
            clearTimeout(wsTimer);
            wsLastErr = err;
            upstreamResponse = null;
          }
        }
        if (!upstreamResponse) {
          return new Response(
            JSON.stringify({ error: "ws_proxy_failed", target: targetHost + ":" + targetPort, attempts: wsAttempts, detail: String(wsLastErr) }),
            { status: 504, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "X-Worker-Rev": "stun-retry-v3" } }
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
        const maxAttempts = 6;
        let upstreamResponse = null;
        let lastErr = null;
        let attempts = 0;

        for (let a = 0; a < maxAttempts; a++) {
          attempts++;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort("upstream_timeout"), 6000);
          try {
            const overrideHost = a === 0 ? targetHost : ("cb" + Date.now().toString(36) + a + Math.floor(Math.random() * 1e6).toString(36) + "." + MAIN_DOMAIN_B);
            upstreamResponse = await fetch(targetUrl.toString(), {
              method: request.method,
              headers: proxyHeaders,
              body: hasBody ? bodyBuf : undefined,
              duplex: hasBody ? "half" : undefined,
              redirect: "manual",
              cf: { resolveOverride: overrideHost },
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
            attempts,
            err: String(lastErr),
          });
          return new Response(
            JSON.stringify({
              error: "upstream_proxy_failed",
              target: `${targetHost}:${targetPort}`,
              attempts,
              detail: String(lastErr),
            }),
            {
              status: 504,
              headers: {
                ...commonHeaders,
                "Content-Type": "application/json",
                "X-Worker-Rev": "stun-retry-v3",
              },
            }
          );
        }

        const responseHeaders = new Headers(upstreamResponse.headers);
        responseHeaders.set("Access-Control-Allow-Origin", "*");
        responseHeaders.set("X-Worker-Rev", "stun-retry-v3");
        responseHeaders.set("X-Attempts", String(attempts));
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
