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
          await env.STUN_HTTPS.put("GLOBAL_V4_PORT", port.toString());
          return new Response("Port Updated");
        } catch (e) {
          return new Response("Error", { status: 400 });
        }
      }

      // --- 2. 获取目标端口 ---
      const clientIP = request.headers.get("cf-connecting-ip") || "";
      const isV6 = clientIP.includes(":");
      let targetPort = isV6 ? env.DEFAULT_V6_PORT : await env.STUN_HTTPS.get("GLOBAL_V4_PORT");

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

      // --- 5. WebSocket (wss://) 反向代理透传 ---
      const upgradeHeader = request.headers.get("Upgrade");
      if (upgradeHeader && upgradeHeader.toLowerCase() === "websocket") {
        const proxyHeaders = new Headers(request.headers);
        proxyHeaders.set("Host", `${targetHost}:${targetPort}`);
        proxyHeaders.set("X-Forwarded-Host", hostname);
        proxyHeaders.set("X-Forwarded-Proto", "wss");
        if (clientIP) {
          proxyHeaders.set("X-Forwarded-For", clientIP);
        }

        const proxyRequest = new Request(targetUrl.toString(), {
          method: request.method,
          headers: proxyHeaders,
          redirect: "manual",
        });

        const upstreamResponse = await fetch(proxyRequest);

        // 101 握手响应直接返回（Workers 不允许修改 101 的 status，保留 webSocket 与头部）
        if (upstreamResponse.webSocket) {
          const responseHeaders = new Headers(upstreamResponse.headers);
          responseHeaders.set("Access-Control-Allow-Origin", "*");
          return new Response(null, {
            status: upstreamResponse.status,
            statusText: upstreamResponse.statusText,
            webSocket: upstreamResponse.webSocket,
            headers: responseHeaders,
          });
        }
        return upstreamResponse;
      }

      // --- 5.5 API 或带 Authorization 的请求反向代理透传 (避免 307 跨源丢弃 Auth 头) ---
      const hasAuth = request.headers.has("Authorization");
      if (pathname.startsWith("/api/") || hasAuth) {
        const proxyHeaders = new Headers(request.headers);
        proxyHeaders.set("Host", `${targetHost}:${targetPort}`);
        proxyHeaders.set("X-Forwarded-Host", hostname);
        proxyHeaders.set("X-Forwarded-Proto", "https");
        if (clientIP) {
          proxyHeaders.set("X-Forwarded-For", clientIP);
        }

        const proxyRequest = new Request(targetUrl.toString(), {
          method: request.method,
          headers: proxyHeaders,
          body: request.method !== "GET" && request.method !== "HEAD" ? request.body : undefined,
          redirect: "manual",
        });

        const upstreamResponse = await fetch(proxyRequest);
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
      return new Response(`Worker Error: ${e.message}`, { status: 500 });
    }
  },
};
