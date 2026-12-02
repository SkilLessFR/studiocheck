const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function buildVisionPrompt(targetId) {
  return [
    `You are reading a photo of an "Online Attendance" TV dashboard.`,
    `The dashboard has 10-12 vertical columns. Each column stacks studio sections vertically:`,
    `- Each studio starts with a dark blue (or dark red, e.g. "NCNS ENG") header cell with white uppercase text.`,
    `- Directly below each header are light-colored cells (white, light blue, grey, or yellow), each containing one 3-5 digit numeric ID, listed top-to-bottom in order.`,
    `- A studio ends right before the next dark blue/red studio header in that same column, or at the bottom of the column.`,
    ``,
    `Find the exact numeric ID "${targetId}" in the image.`,
    `Look straight up in that same column to get the studio header name immediately above it, count all IDs in that studio section top-to-bottom, and determine "${targetId}"'s 1-based position.`,
    ``,
    `Return ONLY valid JSON (no markdown fences):`,
    `{"found":boolean,"studio":string|null,"totalPeople":number|null,"position":number|null,"idsInStudio":string[]}`,
  ].join("\n");
}

function extractJsonFromText(text) {
  const trimmed = String(text || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error("Workers AI did not return JSON.");
    }
    return JSON.parse(match[0]);
  }
}

function normalizeResult(raw, targetId) {
  const found = Boolean(raw?.found);
  const idsInStudio = Array.isArray(raw?.idsInStudio)
    ? raw.idsInStudio.map((v) => String(v).trim()).filter(Boolean)
    : [];

  let position = typeof raw?.position === "number" ? raw.position : null;
  let totalPeople = typeof raw?.totalPeople === "number" ? raw.totalPeople : null;

  if (found && idsInStudio.length > 0) {
    totalPeople = idsInStudio.length;
    const idx = idsInStudio.indexOf(targetId);
    if (idx !== -1) position = idx + 1;
  }

  return {
    found,
    studio: raw?.studio ? String(raw.studio).trim() : null,
    totalPeople,
    position,
    idsInStudio,
  };
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function handleCheck(request, env) {
  if (!env.AI) {
    return jsonResponse({ error: "Workers AI binding is not configured." }, 503);
  }

  let formData;
  try {
    formData = await request.formData();
  } catch {
    return jsonResponse({ error: "Expected multipart/form-data request." }, 400);
  }

  const idRaw = formData.get("id");
  const photo = formData.get("photo");
  const targetId = typeof idRaw === "string" ? idRaw.trim() : "";

  if (!/^\d{2,8}$/.test(targetId)) {
    return jsonResponse({ error: "Please enter a valid numeric ID (2 to 8 digits)." }, 400);
  }

  if (!photo || typeof photo === "string" || typeof photo.arrayBuffer !== "function") {
    return jsonResponse({ error: "Please upload a photo." }, 400);
  }

  const buffer = await photo.arrayBuffer();
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_IMAGE_BYTES) {
    return jsonResponse({ error: "Image must be smaller than 8 MB." }, 400);
  }

  try {
    const bytes = new Uint8Array(buffer);
    const mimeType = photo.type || "image/jpeg";
    const dataUrl = `data:${mimeType};base64,${uint8ToBase64(bytes)}`;

    const result = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: buildVisionPrompt(targetId) },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      max_tokens: 450,
      temperature: 0,
    });

    const text =
      result?.choices?.[0]?.message?.content ||
      result?.response ||
      result?.text ||
      "";
    const parsed = normalizeResult(extractJsonFromText(text), targetId);
    return jsonResponse({ ...parsed, provider: "workers-ai" });
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Workers AI analysis failed." },
      500
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/check") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed." }, 405);
      }
      return handleCheck(request, env);
    }
    const assetRes = await env.ASSETS.fetch(request);
    if (url.pathname === "/" || url.pathname.endsWith(".html") || url.pathname.endsWith(".js")) {
      const headers = new Headers(assetRes.headers);
      headers.set("cache-control", "no-cache");
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    return assetRes;
  },
};
