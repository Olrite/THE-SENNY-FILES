// Minimal AWS SigV4 signer for GET/HEAD requests against Backblaze B2's S3-compatible API.

const encoder = new TextEncoder();

async function hmac(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    typeof key === "string" ? encoder.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
}

async function sha256Hex(data) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(data));
  return toHex(new Uint8Array(digest));
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function regionFromEndpoint(endpoint) {
  const match = /s3\.([a-z0-9-]+)\.backblazeb2\.com/.exec(endpoint);
  return match ? match[1] : "us-east-1";
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`);
}

function canonicalQuery(params) {
  return Object.keys(params)
    .sort()
    .map((key) => `${encodeRfc3986(key)}=${encodeRfc3986(params[key])}`)
    .join("&");
}

async function signedB2Fetch(env, { method, path, query = "", range } = {}) {
  const endpoint = new URL(env.B2_ENDPOINT);
  const region = env.B2_REGION || regionFromEndpoint(env.B2_ENDPOINT);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = "UNSIGNED-PAYLOAD";

  const canonicalHeaders = `host:${endpoint.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");

  let signingKey = await hmac(`AWS4${env.B2_SECRET_ACCESS_KEY}`, dateStamp);
  signingKey = await hmac(signingKey, region);
  signingKey = await hmac(signingKey, "s3");
  signingKey = await hmac(signingKey, "aws4_request");
  const signature = toHex(await hmac(signingKey, stringToSign));

  const headers = new Headers({
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${env.B2_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  });
  if (range) headers.set("range", range);

  const url = query ? `${endpoint.origin}${path}?${query}` : `${endpoint.origin}${path}`;
  return fetch(url, { method, headers });
}

/**
 * Fetch an object from a private B2 bucket. `range` is forwarded so video seeking works.
 */
export async function fetchB2Object(env, key, { method = "GET", range } = {}) {
  const path = `/${encodeSegment(env.B2_BUCKET)}/${key.split("/").map(encodeSegment).join("/")}`;
  return signedB2Fetch(env, { method, path, range });
}

function xmlText(block, tag) {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(block);
  return match ? match[1] : "";
}

/**
 * Summarize objects under vods/. The listing is paged, and each page is small XML.
 */
export async function summarizeB2Bucket(env) {
  const bucket = env.B2_BUCKET || "";
  const endpoint = env.B2_ENDPOINT || "";
  const region = env.B2_REGION || regionFromEndpoint(endpoint);
  const summary = {
    bucket,
    endpoint,
    region,
    ok: false,
    status: null,
    objects: 0,
    bytes: 0,
    videos: 0,
    chats: 0,
    raw_chats: 0,
    thumbnails: 0,
    other: 0,
    truncated: false,
    checked_at: new Date().toISOString(),
  };
  if (!bucket || !endpoint || !env.B2_ACCESS_KEY_ID || !env.B2_SECRET_ACCESS_KEY) {
    summary.error = "B2 is not configured.";
    return summary;
  }

  const path = `/${encodeSegment(bucket)}`;
  let token = "";
  for (let page = 0; page < 30; page++) {
    const params = { "list-type": "2", "max-keys": "1000", prefix: "vods/" };
    if (token) params["continuation-token"] = token;
    const response = await signedB2Fetch(env, { method: "GET", path, query: canonicalQuery(params) });
    summary.status = response.status;
    if (!response.ok) {
      summary.error = `B2 listing failed with HTTP ${response.status}.`;
      return summary;
    }
    const length = Number(response.headers.get("content-length") || 0);
    if (length > 2_000_000) {
      summary.error = "B2 listing response was too large.";
      return summary;
    }
    const xml = await response.text();
    if (xml.length > 2_000_000) {
      summary.error = "B2 listing response was too large.";
      return summary;
    }
    if (!xml.includes("<ListBucketResult")) {
      summary.error = "B2 listing returned an unexpected response.";
      return summary;
    }
    for (const block of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || []) {
      const key = xmlText(block, "Key");
      const size = Number(xmlText(block, "Size")) || 0;
      summary.objects += 1;
      summary.bytes += size;
      if (key.endsWith("/video.mp4")) summary.videos += 1;
      else if (key.endsWith("/chat.json")) summary.chats += 1;
      else if (key.endsWith("/chat-raw.json.gz")) summary.raw_chats += 1;
      else if (key.endsWith("/thumbnail.jpg")) summary.thumbnails += 1;
      else summary.other += 1;
    }
    const truncated = xmlText(xml, "IsTruncated") === "true";
    token = xmlText(xml, "NextContinuationToken");
    if (!truncated || !token) {
      summary.ok = true;
      return summary;
    }
  }
  summary.ok = true;
  summary.truncated = true;
  return summary;
}
