export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
 
    // Private command-management page. The password is checked server-side.
    if (url.pathname === "/admin" && request.method === "GET") {
      return new Response(ADMIN_PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    // Read back the commands currently registered with Discord.
    if (url.pathname === "/admin/status" && request.method === "GET") {
      if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APP_ID) {
        return Response.json({ ok: false, message: "Missing Discord app credentials." }, { status: 500 });
      }
      try {
        const response = await fetch(
          "https://discord.com/api/v10/applications/" + encodeURIComponent(env.DISCORD_APP_ID) + "/commands",
          { headers: { "Authorization": "Bot " + env.DISCORD_BOT_TOKEN } }
        );
        const body = await response.json();
        if (!response.ok) {
          return Response.json({ ok: false, status: response.status, details: body }, { status: 502 });
        }
        return Response.json({
          ok: true,
          commands: Array.isArray(body) ? body.map((command) => ({
            name: command.name,
            id: command.id,
            options: (command.options || []).map((option) => ({
              name: option.name,
              type: option.type,
              required: option.required === true
            }))
          })) : body
        }, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        return Response.json({ ok: false, message: "Could not read Discord commands: " + error.message }, { status: 502 });
      }
    }

    if (url.pathname === "/admin/deploy" && request.method === "POST") {
      if (!env.COMMAND_DEPLOY_PASSWORD || !env.DISCORD_BOT_TOKEN || !env.DISCORD_APP_ID) {
        return Response.json(
          { ok: false, message: "Cloudflare is missing COMMAND_DEPLOY_PASSWORD, DISCORD_BOT_TOKEN, or DISCORD_APP_ID." },
          { status: 500, headers: { "Cache-Control": "no-store" } }
        );
      }

      // Require a same-origin browser request. JSON content type also prevents
      // ordinary cross-site HTML forms from invoking this endpoint.
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) {
        return Response.json({ ok: false, message: "Forbidden origin." }, { status: 403 });
      }

      let input;
      try {
        input = await request.json();
      } catch {
        return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
      }

      if (typeof input.password !== "string" || input.password !== env.COMMAND_DEPLOY_PASSWORD) {
        return Response.json({ ok: false, message: "Incorrect admin password." }, { status: 401 });
      }

      const commands = [
        {
          name: "ping",
          description: "Check whether the uploader bot is responding.",
          type: 1
        },
        {
          name: "upload",
          description: "Upload an image to the GitHub repository.",
          type: 1,
          options: [
            { name: "image", description: "Image to upload (required)", type: 11, required: true },
            { name: "filename", description: "Optional filename (include extension if desired)", type: 3, required: false },
            { name: "folder", description: "Repository folder (defaults to images)", type: 3, required: false }
          ]
        }
      ];

      const commandsUrl =
        "https://discord.com/api/v10/applications/" +
        encodeURIComponent(env.DISCORD_APP_ID) +
        "/commands";
      const discordHeaders = {
        "Authorization": "Bot " + env.DISCORD_BOT_TOKEN,
        "Content-Type": "application/json"
      };

      try {
        // Explicitly remove every existing global command before registering
        // the clean /ping and /upload definitions.
        const listResponse = await fetch(commandsUrl, { headers: discordHeaders });
        const listText = await listResponse.text();
        let existingCommands;
        try {
          existingCommands = JSON.parse(listText);
        } catch {
          existingCommands = listText;
        }

        if (!listResponse.ok || !Array.isArray(existingCommands)) {
          return Response.json(
            {
              ok: false,
              message: "Could not list existing Discord commands (HTTP " + listResponse.status + ").",
              details: existingCommands
            },
            { status: 502, headers: { "Cache-Control": "no-store" } }
          );
        }

        const deleted = [];
        for (const command of existingCommands) {
          const deleteResponse = await fetch(
            commandsUrl + "/" + encodeURIComponent(command.id),
            { method: "DELETE", headers: discordHeaders }
          );

          if (!deleteResponse.ok) {
            const deleteText = await deleteResponse.text();
            return Response.json(
              {
                ok: false,
                message: "Failed while deleting an existing command (HTTP " + deleteResponse.status + ").",
                command: command.name,
                details: deleteText
              },
              { status: 502, headers: { "Cache-Control": "no-store" } }
            );
          }
          deleted.push(command.name);
        }

        // Register each command individually, matching the original working
        // Worker approach (POST /commands) rather than bulk-overwriting.
        const registeredCommands = [];
        for (const command of commands) {
          const registerResponse = await fetch(commandsUrl, {
            method: "POST",
            headers: discordHeaders,
            body: JSON.stringify(command)
          });
          const registerText = await registerResponse.text();
          let registeredCommand;
          try {
            registeredCommand = JSON.parse(registerText);
          } catch {
            registeredCommand = registerText;
          }

          if (!registerResponse.ok) {
            return Response.json(
              {
                ok: false,
                message: "Discord rejected /" + command.name + " registration (HTTP " + registerResponse.status + ").",
                deleted,
                registered: registeredCommands.map((item) => item.name),
                details: registeredCommand
              },
              { status: 502, headers: { "Cache-Control": "no-store" } }
            );
          }
          registeredCommands.push(registeredCommand);
        }

        // Read the final definitions back from Discord so the result reflects
        // the command schema Discord actually stored.
        const verifyResponse = await fetch(commandsUrl, { headers: discordHeaders });
        const verifyBody = await verifyResponse.json();
        if (!verifyResponse.ok || !Array.isArray(verifyBody)) {
          return Response.json(
            {
              ok: false,
              message: "Commands were registered, but verification failed.",
              details: verifyBody
            },
            { status: 502, headers: { "Cache-Control": "no-store" } }
          );
        }

        const verifiedUpload = verifyBody.find((command) => command.name === "upload");
        const imageOption = (verifiedUpload?.options || []).find((option) => option.name === "image");

        return Response.json(
          {
            ok: Boolean(imageOption && imageOption.type === 11 && imageOption.required === true),
            message: imageOption && imageOption.type === 11 && imageOption.required === true
              ? "Registered /ping and /upload. Discord confirms Image is an attachment and required."
              : "Commands registered, but Discord did not store the expected required Image attachment option.",
            deleted,
            commands: verifyBody.map((command) => "/" + command.name),
            uploadOptions: (verifiedUpload?.options || []).map((option) => ({
              name: option.name,
              type: option.type,
              required: option.required === true
            }))
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      } catch (error) {
        return Response.json(
          { ok: false, message: "Could not contact Discord: " + error.message },
          { status: 502, headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    if (url.pathname.startsWith("/admin/")) {
      return new Response("Not found", { status: 404 });
    }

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
          content: "🏓 Pong! The Discord-GitHub uploader is online. or is it? ",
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

      // TEMPORARY DIAGNOSTIC: confirm the exact payload Discord sends.
      // Remove this block after testing; it intentionally skips the upload.
      const resolved = interaction.data.resolved || {};
      const attachmentMap = resolved.attachments || {};
      return Response.json({
        type: 4,
        data: {
          flags: 64,
          content: "UPLOAD DIAGNOSTIC: " + JSON.stringify({
            commandName: interaction.data.name,
            commandId: interaction.data.id,
            options: options.map((option) => ({
              name: option.name,
              type: option.type,
              valueType: typeof option.value,
              hasValue: option.value !== undefined && option.value !== null,
              value: option.name === "image" ? option.value : undefined
            })),
            resolvedKeys: Object.keys(resolved),
            attachmentIds: Object.keys(attachmentMap)
          })
        }
      });

      const attachmentId = options.find(
        (o) => o.name === "image"
      )?.value;

      const customName = options.find(
        (o) => o.name === "filename"
      )?.value;

      const folder =
        options.find((o) => o.name === "folder")?.value ||
        "images";

      const resolvedAttachments = interaction.data.resolved?.attachments || {};
      // Prefer the selected image option; fall back to the only attachment
      // when Discord omits the option value from its interaction payload.
      const attachment =
        (attachmentId && resolvedAttachments[attachmentId]) ||
        (Object.keys(resolvedAttachments).length === 1
          ? Object.values(resolvedAttachments)[0]
          : null);

      if (!attachment) {
        const debug = {
          optionNames: options.map((option) => option.name),
          optionValues: options.map((option) => ({
            name: option.name,
            type: typeof option.value,
            hasValue: option.value !== undefined && option.value !== null,
          })),
          resolvedKeys: Object.keys(interaction.data.resolved || {}),
          attachmentCount: Object.keys(resolvedAttachments).length,
          attachmentIdProvided: Boolean(attachmentId),
        };
        return Response.json({
          type: 4,
          data: {
            content: "No image attachment found.\n\nDiagnostic: " + JSON.stringify(debug),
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


const ADMIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Command Manager</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;background:#101116;color:#f5f5f7;font:16px system-ui,sans-serif}.panel{width:min(100%,420px);padding:28px;border:1px solid #30323b;border-radius:18px;background:#191b23;box-shadow:0 18px 55px #0005}h1{margin:0 0 8px;font-size:25px}p{color:#a9abb7;line-height:1.5}label{display:block;margin:22px 0 8px;font-size:14px}input{width:100%;padding:14px;border:1px solid #444754;border-radius:10px;background:#101116;color:white;font-size:16px}button{width:100%;margin-top:14px;padding:14px;border:0;border-radius:10px;background:#5865f2;color:white;font-weight:700;font-size:15px;cursor:pointer}button:disabled{opacity:.6;cursor:wait}#result{margin-top:16px;padding:12px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}#result:empty{display:none}.hint{font-size:12px;color:#858895}
</style>
</head>
<body>
<main class="panel">
<h1>Command Manager</h1>
<p>Register or update the uploader's Discord slash commands.</p>
<form id="deployForm">
<label for="password">Admin password</label>
<input id="password" type="password" autocomplete="current-password" required>
<button id="deployButton" type="submit">Deploy /ping and /upload</button>
</form>
<div id="result" role="status" aria-live="polite"></div>
<p class="hint">Your password is sent to this Worker over HTTPS and is not saved in the page.</p>
</main>
<script>
const form=document.getElementById("deployForm");
const button=document.getElementById("deployButton");
const result=document.getElementById("result");
form.addEventListener("submit",async(event)=>{
 event.preventDefault();
 button.disabled=true;
 button.textContent="Registering commands…";
 result.textContent="";
 try{
  const response=await fetch("/admin/deploy",{
   method:"POST",
   headers:{"Content-Type":"application/json"},
   body:JSON.stringify({password:document.getElementById("password").value})
  });
  const data=await response.json();
  result.textContent=(data.ok?"SUCCESS: ":"ERROR: ")+(data.message||"Unknown response")+(data.commands?"\\n"+data.commands.join(", "):"")+(data.details?"\\n"+JSON.stringify(data.details):"");
  result.style.background=data.ok?"#173b2b":"#492126";
 }catch(error){
  result.textContent="Request failed: "+error.message;
  result.style.background="#492126";
 }finally{
  button.disabled=false;
  button.textContent="Deploy /ping and /upload";
  document.getElementById("password").value="";
 }
});
</script>
</body>
</html>`;
