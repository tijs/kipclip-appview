import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import http from "node:http";
import https from "node:https";

// Connect to the checked address, retaining the hostname for HTTP and TLS.
// Restrict previews to public IPv4 destinations and standard web ports.
export function publicAddress(address) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 &&
      (b === 168 || (b === 0 && (c === 0 || c === 2)) ||
        (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

function requestHead(url, address, signal) {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.get({
      hostname: address,
      servername: url.hostname,
      agent: false,
      signal,
      path: url.pathname + url.search,
      headers: {
        host: url.hostname,
        "user-agent":
          "kipclip-bot/1.0 (Bookmark enrichment; +https://kipclip.com)",
        accept: "text/html",
        "accept-encoding": "identity",
      },
    }, async (res) => {
      try {
        const status = res.statusCode;
        if (
          [301, 302, 303, 307, 308].includes(status) && res.headers.location
        ) {
          resolve({ next: new URL(res.headers.location, url) });
          return;
        }
        if (
          status !== 200 ||
          !/^text\/html\b/i.test(res.headers["content-type"] ?? "")
        ) {
          resolve({});
          return;
        }
        const decoder = new TextDecoder();
        let html = "", remaining = 256 * 1024;
        for await (const chunk of res) {
          html += decoder.decode(chunk.subarray(0, remaining), {
            stream: true,
          });
          remaining -= chunk.length;
          if (remaining <= 0 || /<\/head\s*>/i.test(html)) break;
        }
        resolve({ html: html + decoder.decode() });
      } catch (error) {
        reject(error);
      } finally {
        res.destroy();
      }
    });
    req.on("error", reject);
  });
}

export async function pageHead(url, signal) {
  for (let hop = 0; hop <= 3; hop++) {
    if (
      !["https:", "http:"].includes(url.protocol) || url.username ||
      url.password || url.port ||
      !url.hostname.includes(".") ||
      /\.(localhost|invalid|internal|local|test)\.?$/i.test(url.hostname)
    ) return;
    const { address } = await lookup(url.hostname, { family: 4 });
    signal.throwIfAborted();
    if (!publicAddress(address)) return;
    const { html, next } = await requestHead(url, address, signal);
    if (!next) return html;
    if (url.protocol === "https:" && next.protocol !== "https:") return;
    url = next;
  }
}
