#!/usr/bin/env node

/**
 * Google MCP - App Password Edition
 * Uses IMAP for Gmail + CalDAV for Calendar
 * No OAuth required — just a Google app password
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { z } from "zod";

const GMAIL_USER = process.env.GMAIL_USER || process.env.GOG_ACCOUNT;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

// ─── Gmail via IMAP ───────────────────────────────────────────────

async function listEmails(query = "ALL", maxResults = 10) {
  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    logger: false,
  });

  const messages = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      // Search based on query
      let searchCriteria;
      if (query === "is:unread" || query === "unread") {
        searchCriteria = { unseen: true };
      } else if (query.startsWith("from:")) {
        searchCriteria = { from: query.replace("from:", "") };
      } else if (query.startsWith("subject:")) {
        searchCriteria = { subject: query.replace("subject:", "") };
      } else {
        searchCriteria = { all: true };
      }

      const messageIds = await client.search(searchCriteria);
      const toFetch = messageIds.slice(-maxResults).reverse();

      for (const id of toFetch) {
        const msg = await client.fetchOne(id, {
          envelope: true,
          flags: true,
          bodyStructure: true,
        });
        messages.push({
          id: String(id),
          from: msg.envelope.from.map((f) => `${f.name} <${f.address}>`).join(", "),
          to: msg.envelope.to.map((t) => `${t.name} <${t.address}>`).join(", "),
          subject: msg.envelope.subject || "(no subject)",
          date: msg.envelope.date,
          unread: !msg.flags.has("\\Seen"),
        });
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e) {
    return { error: e.message };
  }
  return { messages, total: messages.length };
}

async function readEmail(uid) {
  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    logger: false,
  });

  let result = {};
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const msg = await client.fetchOne(uid, {
        envelope: true,
        flags: true,
        source: true,
      });
      const source = msg.source.toString("utf-8");

      // Extract plain text body (simple extraction)
      let body = source;
      const textMatch = source.match(/Content-Type: text\/plain[\s\S]*?\r\n\r\n([\s\S]*?)(?=\r\n--|\r\nContent-Type)/);
      if (textMatch) body = textMatch[1].replace(/=\r\n/g, "").replace(/=[0-9A-F]{2}/gi, (m) => String.fromCharCode(parseInt(m.slice(1), 16)));

      result = {
        id: uid,
        from: msg.envelope.from.map((f) => `${f.name} <${f.address}>`).join(", "),
        to: msg.envelope.to.map((t) => `${t.name} <${t.address}>`).join(", "),
        subject: msg.envelope.subject || "(no subject)",
        date: msg.envelope.date,
        unread: !msg.flags.has("\\Seen"),
        body: body.substring(0, 5000),
      };
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e) {
    return { error: e.message };
  }
  return result;
}

async function sendEmail(to, subject, body) {
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });

  try {
    const info = await transporter.sendMail({
      from: GMAIL_USER,
      to,
      subject,
      text: body,
    });
    return { success: true, messageId: info.messageId };
  } catch (e) {
    return { error: e.message };
  }
}

async function archiveEmail(uid) {
  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    logger: false,
  });

  try {
    await client.connect();
    // Move to All Mail (archive in Gmail)
    await client.messageMove(uid, "[Gmail]/All Mail");
    await client.logout();
    return { success: true };
  } catch (e) {
    return { error: e.message };
  }
}

async function trashEmail(uid) {
  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    logger: false,
  });

  try {
    await client.connect();
    await client.messageMove(uid, "[Gmail]/Trash");
    await client.logout();
    return { success: true };
  } catch (e) {
    return { error: e.message };
  }
}

// ─── Calendar via CalDAV ──────────────────────────────────────────

async function caldavRequest(method, body = null) {
  const url = "https://www.google.com/calendar/dav/" + encodeURIComponent(GMAIL_USER) + "/events/";
  
  const headers = {
    "Authorization": "Basic " + Buffer.from(GMAIL_USER + ":" + GMAIL_APP_PASSWORD).toString("base64"),
    "Content-Type": "application/xml; charset=utf-8",
    "Depth": "1",
  };

  const opts = { method, headers };
  if (body) opts.body = body;

  const res = await fetch(url, opts);
  const text = await res.text();
  return { status: res.status, body: text };
}

function parseEvents(xml) {
  const events = [];
  // Simple regex-based parsing for CalDAV responses
  const hrefRegex = /<d:href>([^<]+)<\/d:href>/g;
  const hrefs = [];
  let match;
  while ((match = hrefRegex.exec(xml)) !== null) {
    if (match[1].endsWith(".ics")) hrefs.push(match[1]);
  }

  // Extract VEVENT blocks
  const veventRegex = /BEGIN:VEVENT[\s\S]*?END:VEVENT/g;
  const vevents = xml.match(veventRegex) || [];

  for (const ve of vevents) {
    const uid = ve.match(/UID:(.*)/)?.[1]?.trim() || "";
    const summary = ve.match(/SUMMARY:(.*)/)?.[1]?.trim() || "";
    const dtstart = ve.match(/DTSTART[^:]*:(.*)/)?.[1]?.trim() || "";
    const dtend = ve.match(/DTEND[^:]*:(.*)/)?.[1]?.trim() || "";
    const location = ve.match(/LOCATION:(.*)/)?.[1]?.trim() || "";
    const description = ve.match(/DESCRIPTION:(.*)/)?.[1]?.trim() || "";

    events.push({
      uid,
      summary,
      start: parseICalDate(dtstart),
      end: parseICalDate(dtend),
      location,
      description,
    });
  }
  return events;
}

function parseICalDate(d) {
  if (!d) return null;
  // Handle various iCal date formats
  const clean = d.replace(/[TZ]/g, "");
  if (clean.length === 8) {
    // Date only (YYYYMMDD)
    return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  }
  if (clean.length >= 14) {
    // DateTime (YYYYMMDDTHHMMSS)
    return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}T${clean.slice(8, 10)}:${clean.slice(10, 12)}:${clean.slice(12, 14)}`;
  }
  return d;
}

function toCalDAVDate(isoOrCompact) {
  if (!isoOrCompact) return null;
  // Already compact format (YYYYMMDDTHHMMSSZ)
  if (/^\d{8}T\d{6}Z?$/.test(isoOrCompact)) return isoOrCompact;
  // ISO format with dashes/colons -> compact
  const d = new Date(isoOrCompact);
  if (isNaN(d.getTime())) return isoOrCompact; // fallback
  return d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
}

async function listEvents(timeMin, timeMax, maxResults = 10) {
  // CalDAV REPORT request with time range
  const timeRangeStart = toCalDAVDate(timeMin) || new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  const timeRangeEnd = toCalDAVDate(timeMax) || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  const body = `<?xml version="1.0" encoding="utf-8" ?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag />
    <c:calendar-data />
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${timeRangeStart}" end="${timeRangeEnd}" />
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const result = await caldavRequest("REPORT", body);
  if (result.status >= 400) {
    return { error: `CalDAV error: ${result.status}`, body: result.body.substring(0, 500) };
  }
  const events = parseEvents(result.body);
  return { events: events.slice(0, maxResults), total: events.length };
}

async function createEvent(summary, start, end, description, location) {
  const uid = `${Date.now()}-${Math.random().toString(36).slice(2)}@google-mcp-appkey`;
  
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Google MCP AppKey//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTART:${formatICalDate(start)}`,
    `DTEND:${formatICalDate(end)}`,
    `SUMMARY:${summary}`,
    description ? `DESCRIPTION:${description}` : "",
    location ? `LOCATION:${location}` : "",
    "END:VEVENT",
    "END:VCALENDAR",
  ].filter(Boolean).join("\r\n");

  const url = `https://www.google.com/calendar/dav/${encodeURIComponent(GMAIL_USER)}/events/${uid}.ics`;
  
  const headers = {
    "Authorization": "Basic " + Buffer.from(GMAIL_USER + ":" + GMAIL_APP_PASSWORD).toString("base64"),
    "Content-Type": "text/calendar; charset=utf-8",
  };

  try {
    const res = await fetch(url, { method: "PUT", headers, body: ics });
    return { success: res.status === 201 || res.status === 204, uid, status: res.status };
  } catch (e) {
    return { error: e.message };
  }
}

async function deleteEvent(eventId) {
  // eventId is the .ics filename or UID
  const filename = eventId.endsWith(".ics") ? eventId : `${eventId}.ics`;
  const url = `https://www.google.com/calendar/dav/${encodeURIComponent(GMAIL_USER)}/events/${filename}`;
  
  const headers = {
    "Authorization": "Basic " + Buffer.from(GMAIL_USER + ":" + GMAIL_APP_PASSWORD).toString("base64"),
  };

  try {
    const res = await fetch(url, { method: "DELETE", headers });
    return { success: res.status === 204 || res.status === 200, status: res.status };
  } catch (e) {
    return { error: e.message };
  }
}

function formatICalDate(isoStr) {
  // Convert ISO date to iCal format (YYYYMMDDTHHMMSSZ)
  return isoStr.replace(/[-:]/g, "").replace(/\.\d{3}/, "").replace(/Z$/, "") + (isoStr.endsWith("Z") ? "Z" : "");
}

// ─── MCP Server ───────────────────────────────────────────────────

const server = new McpServer({ name: "google-mcp-appkey", version: "1.0.0" });

// Gmail tools
server.tool("gmail_list", "List emails from Gmail via IMAP", {
  query: z.string().optional().describe("Search query: 'is:unread', 'from:someone@example.com', 'subject:test', or 'ALL'"),
  maxResults: z.number().optional().default(10).describe("Max emails to return"),
}, async ({ query, maxResults }) => {
  const result = await listEmails(query, maxResults);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("gmail_read", "Read a specific email by UID", {
  id: z.string().describe("Email UID to read"),
}, async ({ id }) => {
  const result = await readEmail(id);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("gmail_send", "Send an email via SMTP", {
  to: z.string().describe("Recipient email"),
  subject: z.string().describe("Email subject"),
  body: z.string().describe("Email body (plain text)"),
}, async ({ to, subject, body }) => {
  const result = await sendEmail(to, subject, body);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("gmail_archive", "Archive an email (move to All Mail)", {
  id: z.string().describe("Email UID to archive"),
}, async ({ id }) => {
  const result = await archiveEmail(id);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("gmail_trash", "Move an email to trash", {
  id: z.string().describe("Email UID to trash"),
}, async ({ id }) => {
  const result = await trashEmail(id);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

// Calendar tools
server.tool("calendar_list", "List upcoming calendar events via CalDAV", {
  timeMin: z.string().optional().describe("Start time (ISO 8601)"),
  timeMax: z.string().optional().describe("End time (ISO 8601)"),
  maxResults: z.number().optional().default(10).describe("Max events to return"),
}, async ({ timeMin, timeMax, maxResults }) => {
  const result = await listEvents(timeMin, timeMax, maxResults);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("calendar_create", "Create a calendar event via CalDAV", {
  summary: z.string().describe("Event title"),
  start: z.string().describe("Start time (ISO 8601)"),
  end: z.string().describe("End time (ISO 8601)"),
  description: z.string().optional().describe("Event description"),
  location: z.string().optional().describe("Event location"),
}, async ({ summary, start, end, description, location }) => {
  const result = await createEvent(summary, start, end, description, location);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("calendar_delete", "Delete a calendar event via CalDAV", {
  eventId: z.string().describe("Event ID or .ics filename to delete"),
}, async ({ eventId }) => {
  const result = await deleteEvent(eventId);
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

// Start
const transport = new StdioServerTransport();
await server.connect(transport);
