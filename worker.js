export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") {
      return new Response("Discord Image Uploader Active", {
        status: 200,
      });
    }

    
    // 1. Verify Discord Ed25519 signature
    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");
    const rawBody = await request.text();

    if (
      !signature ||
      !timestamp ||
      !(await verifyDiscordRequest(
        rawBody,
        signature,
        timestamp,
        env.DISCORD_PUBLIC_KEY
      ))
    ) {
      return new Response("Invalid request signature", {
        status: 401,
      });
    }

    let interaction;

    try {
      interaction = JSON.parse(rawBody);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    // 2. Discord endpoint verification
    if (interaction.type === 1) {
      return Response.json({ type: 1 });
    }

    // 3. Handle /ping command
    if (
      interaction.type === 2 &&
      interaction.data?.name === "ping"
    ) {
      return Response.json({
        type: 4,
        data: {
          content: "🏓 Pong! The Discord-GitHub uploader is online.",
          flags: 64,
        },
      });
    }

    // 4. Handle /upload command
    if (
      interaction.type === 2 &&
      interaction.data?.name === "upload"
    ) {
      const options = interaction.data.options || [];

      const attachmentId = options.find(
        (o) => o.name === "image"
      )?.value;

      const customName = options.find(
        (o) => o.name === "filename"
      )?.value;

      const folder =
        options.find((o) => o.name === "folder")?.value ||
        "images";

      const attachment =
        interaction.data.resolved?.attachments?.[attachmentId];

      if (!attachment) {
        return Response.json({
          type: 4,
          data: {
            content: "No image attachment found.",
            flags: 64,
          },
        });
      }

      // Defer response
      ctx.waitUntil(
        processAndUpload(
          interaction,
          attachment,
          customName,
          folder,
          env
        )
      );

      return Response.json({ type: 5 });
    }

    return new Response("Unhandled interaction", {
      status: 400,
    });
  },
};


// ==========================================
// IMAGE PROCESSING AND GITHUB UPLOAD
// ==========================================

async function processAndUpload(
  interaction,
  attachment,
  customName,
  folder,
  env
) {
  const webhookUrl =
    `https://discord.com/api/v10/webhooks/` +
    `${env.DISCORD_APP_ID}/${interaction.token}/messages/@original`;

  try {
    // Validate image
    if (!attachment.content_type?.startsWith("image/")) {
      throw new Error("Only image attachments are supported.");
    }

    const MAX_SIZE = 10 * 1024 * 1024;

    if (attachment.size > MAX_SIZE) {
      throw new Error("Image exceeds the 10 MB upload limit.");
    }

    // Generate safe filename
    const origExt =
      attachment.filename.split(".").pop() || "png";

    const safeName = customName
      ? sanitizeFilename(
          customName.includes(".")
            ? customName
            : `${customName}.${origExt}`
        )
      : `${Date.now()}-${sanitizeFilename(attachment.filename)}`;

    const cleanFolder = sanitizeFolder(folder);
    const repoPath = `${cleanFolder}/${safeName}`;
    const branch = env.GITHUB_BRANCH || "main";

    // Download image from Discord
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    let imgRes;

    try {
      imgRes = await fetch(attachment.url, {
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!imgRes.ok) {
      throw new Error(
        `Discord download failed (${imgRes.status}).`
      );
    }

    const buffer = await imgRes.arrayBuffer();

    if (buffer.byteLength > MAX_SIZE) {
      throw new Error("Downloaded image exceeds 10 MB.");
    }

    // Binary to Base64
    const bytes = new Uint8Array(buffer);
    let binary = "";

    const chunkSize = 0x8000;

    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(
        ...bytes.subarray(i, i + chunkSize)
      );
    }

    const base64Content = btoa(binary);

    // GitHub API URL
    const encodedPath = repoPath
      .split("/")
      .map(encodeURIComponent)
      .join("/");

    const apiUrl =
      `https://api.github.com/repos/` +
      `${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodedPath}`;

    const ghHeaders = {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Discord-GitHub-Image-Uploader",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    // Check existing file
    let sha;

    const checkRes = await fetch(
      `${apiUrl}?ref=${encodeURIComponent(branch)}`,
      { headers: ghHeaders }
    );

    if (checkRes.ok) {
      const existing = await checkRes.json();
      sha = existing.sha;
    } else if (checkRes.status !== 404) {
      const error = await checkRes.json();

      throw new Error(
        `GitHub lookup failed: ${
          error.message || checkRes.status
        }`
      );
    }

    // Upload to GitHub
    const putBody = {
      message: `Upload image ${safeName}`,
      content: base64Content,
      branch,
    };

    if (sha) {
      putBody.sha = sha;
    }

    const putRes = await fetch(apiUrl, {
      method: "PUT",
      headers: {
        ...ghHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(putBody),
    });

    const putData = await putRes.json();

    if (!putRes.ok) {
      throw new Error(
        `GitHub upload failed (${putRes.status}): ${
          putData.message || "Unknown error"
        }`
      );
    }

    // Correct GitHub raw URL
    const rawUrl =
      `https://raw.githubusercontent.com/` +
      `${env.GITHUB_OWNER}/${env.GITHUB_REPO}/` +
      `${encodeURIComponent(branch)}/${encodedPath}`;

    const relativePath = `/${repoPath}`;

    // Update Discord response
    await updateDiscordMessage(webhookUrl, {
      content: [
        "**✅ Upload successful!**",
        `**Repository path:** \`${repoPath}\``,
        "**Raw URL Markdown:**",
        "```markdown",
        `![${safeName}](${rawUrl})`,
        "```",
        "**Repo Root Path Markdown:**",
        "```markdown",
        `![${safeName}](${relativePath})`,
        "```",
        "**Direct URL:**",
        rawUrl,
      ].join("\n\n"),
      allowed_mentions: {
        parse: [],
      },
    });
  } catch (err) {
    await updateDiscordMessage(webhookUrl, {
      content: `**Upload failed:** ${err.message}`,
      allowed_mentions: {
        parse: [],
      },
    });
  }
}


// ==========================================
// DISCORD MESSAGE UPDATE
// ==========================================

async function updateDiscordMessage(url, payload) {
  const response = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(
      `Discord response update failed (${response.status}).`
    );
  }

  return response;
}


// ==========================================
// FILENAME SANITIZATION
// ==========================================

function sanitizeFilename(filename) {
  const cleaned = filename
    .replace(/[\\/\\\\]/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 150);

  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("Invalid filename.");
  }

  return cleaned;
}


// ==========================================
// FOLDER SANITIZATION
// ==========================================

function sanitizeFolder(folder) {
  const cleaned = String(folder)
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((part) => {
      const safe = part.replace(/[^a-zA-Z0-9._-]/g, "_");

      if (safe === "." || safe === "..") {
        throw new Error("Invalid folder path.");
      }

      return safe;
    })
    .join("/");

  return cleaned || "images";
}


// ==========================================
// DISCORD SIGNATURE VERIFICATION
// ==========================================

async function verifyDiscordRequest(
  body,
  signatureHex,
  timestamp,
  publicKeyHex
) {
  try {
    if (!/^\d{1,20}$/.test(timestamp)) {
      return false;
    }

    const timestampNumber = Number(timestamp);

    if (
      !Number.isSafeInteger(timestampNumber) ||
      Math.abs(Date.now() / 1000 - timestampNumber) > 300
    ) {
      return false;
    }

    if (
      !/^[0-9a-fA-F]{128}$/.test(signatureHex) ||
      !/^[0-9a-fA-F]{64}$/.test(publicKeyHex)
    ) {
      return false;
    }

    const keyBytes = hexToBytes(publicKeyHex);
    const sigBytes = hexToBytes(signatureHex);

    const msgBytes = new TextEncoder().encode(
      timestamp + body
    );

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      sigBytes,
      msgBytes
    );
  } catch {
    return false;
  }
}


// ==========================================
// HEX TO BYTES
// ==========================================

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }

  return bytes;
}
