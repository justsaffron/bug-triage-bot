// ============================================================
// HERBIE — Marvel SNAP Feedback Bot (Claude-powered)
// Deploy to Railway / Render / Fly.io
// ============================================================
// npm install @slack/web-api express
// ============================================================

const express = require("express");
const { WebClient } = require("@slack/web-api");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const slack = new WebClient(process.env.SLACK_BOT_TOKEN);

const JIRA_BASE       = process.env.JIRA_BASE_URL;
const JIRA_EMAIL      = process.env.JIRA_EMAIL;
const JIRA_TOKEN      = process.env.JIRA_API_TOKEN;
const JIRA_PROJECT    = "SNAP";
const PRODUCERS_ID    = process.env.SNAP_PRODUCERS_GROUP_ID;
const SNAP_PRODUCT_ID = process.env.SNAP_PRODUCT_GROUP_ID;
const ANTHROPIC_KEY   = process.env.ANTHROPIC_API_KEY;
const CHANNEL_ID      = "C0AHET9E63A"; // ⚠️ TESTING — change to "CEFMNFUGH" for production

// Prevent duplicate processing if Slack retries the same event
const processedThreads = new Set();

// ─── Jira helpers ──────────────────────────────────────────────────────────
const jiraAuth    = Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString("base64");
const jiraHeaders = {
  "Authorization": `Basic ${jiraAuth}`,
  "Content-Type":  "application/json",
};

// Fetches recent open bugs as candidates for Claude to evaluate.
// Intentionally broad — Claude handles the nuanced similarity judgement.
async function fetchRecentJiraBugs() {
  const windowStart = new Date();
  windowStart.setDate(windowStart.getDate() - 180);
  const dateStr = windowStart.toISOString().split("T")[0];

  const jql = (
    `project = ${JIRA_PROJECT}` +
    ` AND issuetype = Bug` +
    ` AND created >= "${dateStr}"` +
    ` ORDER BY created DESC`
  );

  console.log(`[HERBIE] Fetching recent bugs with JQL: ${jql}`);

  const res = await fetch(`${JIRA_BASE}/rest/api/3/search/jql`, {
    method: "POST",
    headers: jiraHeaders,
    body: JSON.stringify({ jql, maxResults: 20, fields: ["summary", "description", "status"] }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira search failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  console.log(`[HERBIE] Fetched ${data.issues?.length ?? 0} candidate bug(s)`);
  return data.issues || [];
}

async function createJiraBug(summary, description, slackLink) {
  const sanitizedDesc = sanitizeText(description);

  const body = {
    fields: {
      project:   { key: JIRA_PROJECT },
      issuetype: { name: "Bug" },
      summary,
      description: {
        type: "doc", version: 1,
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: sanitizedDesc }],
          },
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Slack report: " },
              { type: "text", text: slackLink, marks: [{ type: "link", attrs: { href: slackLink } }] },
            ],
          },
        ],
      },
      // Department field: customfield_10074 is the field ID,
      // { id: "10546" } references the "Product" option by its option ID.
      customfield_10074: { id: "10546" },
    },
  };

  const res = await fetch(`${JIRA_BASE}/rest/api/3/issue`, {
    method: "POST",
    headers: jiraHeaders,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira create failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  console.log(`[HERBIE] Jira ticket created: ${data.key}`);
  return data;
}

// Adds a comment to an existing Jira ticket linking back to the Slack post
async function addJiraComment(issueKey, slackLink, slackMessageText) {
  const body = {
    body: {
      type: "doc", version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "A similar bug was reported in Slack:",
            },
          ],
        },
        {
          type: "blockquote",
          content: [{
            type: "paragraph",
            content: [{ type: "text", text: sanitizeText(slackMessageText) }],
          }],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Slack post: " },
            { type: "text", text: slackLink, marks: [{ type: "link", attrs: { href: slackLink } }] },
          ],
        },
      ],
    },
  };

  const res = await fetch(`${JIRA_BASE}/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    headers: jiraHeaders,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    // Non-fatal — log but don't throw; the duplicate reply already went to Slack
    console.error(`[HERBIE] Failed to add Jira comment to ${issueKey} (${res.status}): ${errText}`);
  } else {
    console.log(`[HERBIE] Comment added to ${issueKey}`);
  }
}

// ─── Claude helper ─────────────────────────────────────────────────────────
// Sends the new Slack report + list of existing Jira tickets to Claude.
// Claude returns structured JSON so we can branch without brittle string parsing.
//
// Response schema:
// {
//   "isDuplicate": true | false,
//   "duplicateKey": "SNAP-123" | null,  // only set when isDuplicate is true
//   "summary": "one-sentence description of the bug"
// }
async function analyseWithClaude(newReport, existingTickets) {
  const ticketList = existingTickets.length > 0
    ? existingTickets.map(t =>
        `- ${t.key}: ${t.fields.summary} [${t.fields.status?.name ?? "Unknown"}]`
      ).join("\n")
    : "None";

  const prompt = [
    `You are a bug-triage assistant for Marvel SNAP.`,
    ``,
    `A new bug report has been submitted via Slack:`,
    `"""`,
    sanitizeText(newReport),
    `"""`,
    ``,
    `Here are the existing open Jira bugs (last 180 days):`,
    ticketList,
    ``,
    `Your tasks:`,
    `1. Determine whether the new report is a duplicate of any existing ticket.`,
    `   A duplicate means the core issue is essentially the same, even if the wording differs.`,
    `2. Write a concise one-sentence bug summary suitable for a Jira description`,
    `   (even if it is a duplicate — this will be used as a comment preview).`,
    ``,
    `Respond ONLY with a valid JSON object in this exact format, no extra text:`,
    `{`,
    `  "isDuplicate": true or false,`,
    `  "duplicateKey": "SNAP-XXX" or null,`,
    `  "summary": "one sentence describing the bug"`,
    `}`,
  ].join("\n");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type":      "application/json",
      "x-api-key":         ANTHROPIC_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model:      "claude-sonnet-4-20250514",
      max_tokens: 256,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Claude API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const raw  = data.content?.[0]?.text ?? "";
  console.log(`[HERBIE] Claude raw response: ${raw}`);

  try {
    // Strip accidental markdown fences before parsing
    const clean = raw.replace(/```json|```/g, "").trim();
    return JSON.parse(clean);
  } catch {
    throw new Error(`Claude returned invalid JSON: ${raw}`);
  }
}

// ─── Slack helpers ─────────────────────────────────────────────────────────
async function replyInThread(channelId, threadTs, text) {
  await slack.chat.postMessage({ channel: channelId, thread_ts: threadTs, text });
}

function buildSlackPermalink(channelId, ts) {
  return `https://app.slack.com/client/${channelId}/${ts.replace(".", "")}`;
}

// ─── Text utilities ────────────────────────────────────────────────────────
function sanitizeText(text) {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}

// ─── Message type detection ────────────────────────────────────────────────
function parseMessageType(text) {
  if (/\[bug\]/i.test(text))      return "bug";
  if (/\[feedback\]/i.test(text)) return "feedback";
  return null;
}

function stripTag(text) {
  return text.replace(/^\s*\[(bug|feedback)\]\s*/i, "").trim();
}

// ─── Main Slack event handler ──────────────────────────────────────────────
app.post("/slack/events", async (req, res) => {
  const { type, challenge, event } = req.body;

  if (type === "url_verification") return res.json({ challenge });

  console.log("[HERBIE] Incoming event:", JSON.stringify({
    type:    event?.type,
    subtype: event?.subtype,
    bot_id:  event?.bot_id,
    channel: event?.channel,
    text:    event?.text?.slice(0, 60),
  }));

  if (
    event?.type   !== "message" ||
    event.subtype ||
    event.bot_id  ||
    event.channel !== CHANNEL_ID
  ) return res.sendStatus(200);

  res.sendStatus(200);

  const eventKey = event.thread_ts || event.ts;
  if (processedThreads.has(eventKey)) {
    console.log(`[HERBIE] Skipping already-processed thread: ${eventKey}`);
    return;
  }
  processedThreads.add(eventKey);
  setTimeout(() => processedThreads.delete(eventKey), 10 * 60 * 1000);

  try {
    const rawText = (event.text || "").trim();
    if (rawText.length < 10) {
      console.log("[HERBIE] Message too short, ignoring.");
      return;
    }

    const msgType = parseMessageType(rawText);

    // ── Untagged — prompt the user ───────────────────────────────────────
    if (!msgType) {
      console.log("[HERBIE] No tag found, prompting user.");
      await replyInThread(
        CHANNEL_ID, event.ts,
        `👋 Thanks for the report! Please tag your message so we can route it correctly:\n` +
        `• *\`[bug]\`* — something is broken or not working as expected\n` +
        `• *\`[feedback]\`* — a suggestion or idea to improve the game`
      );
      return;
    }

    const cleanText = stripTag(rawText);

    // ── Feedback — notify product team, skip Jira ───────────────────────
    if (msgType === "feedback") {
      console.log("[HERBIE] Feedback submission, notifying product team.");
      const productMention = SNAP_PRODUCT_ID
        ? `<!subteam^${SNAP_PRODUCT_ID}|snap_product>`
        : "@snap_product";

      await replyInThread(
        CHANNEL_ID, event.ts,
        `💡 Thanks for the feedback!\n${productMention} — a player has shared an idea or suggestion:\n\n> ${cleanText}`
      );
      return;
    }

    // ── Bug — run Claude-powered triage ─────────────────────────────────
    console.log("[HERBIE] Bug submission, starting Claude triage.");

    const existingTickets = await fetchRecentJiraBugs();
    const analysis        = await analyseWithClaude(cleanText, existingTickets);
    const slackPermalink  = buildSlackPermalink(CHANNEL_ID, event.ts);

    if (analysis.isDuplicate && analysis.duplicateKey) {
      // ── Duplicate detected ─────────────────────────────────────────────
      const jiraUrl = `${JIRA_BASE}/browse/${analysis.duplicateKey}`;
      console.log(`[HERBIE] Claude flagged duplicate: ${analysis.duplicateKey}`);

      await replyInThread(
        CHANNEL_ID, event.ts,
        [
          `👀 This looks similar to an existing bug.`,
          `Existing Jira ticket: <${jiraUrl}|${analysis.duplicateKey}>`,
          `> ${analysis.summary}`,
          `No new ticket was created. A link to this Slack report has been added to the existing ticket.`,
        ].join("\n")
      );

      // Cross-reference back to the Jira ticket so the team has full context
      await addJiraComment(analysis.duplicateKey, slackPermalink, cleanText);

    } else {
      // ── New ticket ─────────────────────────────────────────────────────
      // Use Claude's concise summary as the Jira description; fall back to
      // the raw message if Claude didn't return one.
      const jiraSummary = sanitizeText(cleanText).slice(0, 80) +
        (cleanText.length > 80 ? "..." : "");

      const description = analysis.summary
        ? `${analysis.summary}\n\n${sanitizeText(cleanText)}`
        : sanitizeText(cleanText);

      const newIssue = await createJiraBug(jiraSummary, description, slackPermalink);
      const jiraUrl  = `${JIRA_BASE}/browse/${newIssue.key}`;

      const producersMention = PRODUCERS_ID
        ? `<!subteam^${PRODUCERS_ID}|snap_producers>`
        : "@snap_producers";

      await replyInThread(
        CHANNEL_ID, event.ts,
        [
          `✅ New Jira bug created: <${jiraUrl}|${newIssue.key}>`,
          `*${jiraSummary}*`,
          `> ${analysis.summary}`,
          ``,
          `${producersMention} please assign this ticket to the right person.`,
        ].join("\n")
      );
    }

  } catch (err) {
    console.error("[HERBIE] Error:", err);
    await replyInThread(
      CHANNEL_ID, event.ts,
      `⚠️ HERBIE ran into a problem and couldn't process this report:\n\`${err.message}\`\nPlease file the Jira ticket manually.`
    ).catch(e => console.error("[HERBIE] Failed to post error reply:", e));
  }
});

app.listen(process.env.PORT || 3000, () =>
  console.log("[HERBIE] Online. 🤖"));
