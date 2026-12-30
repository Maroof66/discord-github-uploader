const applicationId = process.env.DISCORD_APP_ID;
const botToken = process.env.DISCORD_BOT_TOKEN;

if (!applicationId || !botToken) {
  throw new Error("Missing DISCORD_APP_ID or DISCORD_BOT_TOKEN GitHub Actions secrets.");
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
      {
        name: "image",
        description: "Image to upload",
        type: 11,
        required: true
      },
      {
        name: "filename",
        description: "Optional filename (include extension if desired)",
        type: 3,
        required: false
      },
      {
        name: "folder",
        description: "Repository folder (defaults to images)",
        type: 3,
        required: false
      }
    ]
  }
];

const response = await fetch(
  `https://discord.com/api/v10/applications/${applicationId}/commands`,
  {
    method: "PUT",
    headers: {
      Authorization: `Bot ${botToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commands)
  }
);

const body = await response.text();

if (!response.ok) {
  throw new Error(`Discord command registration failed (${response.status}): ${body}`);
}

console.log("Successfully registered these global slash commands:");
for (const command of JSON.parse(body)) {
  console.log(`- /${command.name}`);
}
