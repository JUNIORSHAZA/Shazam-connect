const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const express = require("express");
const rateLimit = require("express-rate-limit");
const fs = require("fs");
const path = require("path");

const SESSION_DIR = process.env.SESSION_DIR || "./auth_info";
const PHONE_NUMBER = (process.env.WHATSAPP_NUMBER || "").replace(/\D/g, "");
const PREFIX = process.env.COMMAND_PREFIX || "!";
const WARN_LIMIT = Number(process.env.WARN_LIMIT || 3);
const DATA_DIR = process.env.DATA_DIR || "./data";
const SETTINGS_FILE = path.join(DATA_DIR, "groups.json");

fs.mkdirSync(SESSION_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

let groupSettings = {};
try {
  groupSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
} catch {}
function saveSettings() {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(groupSettings, null, 2));
}
function settingsFor(groupId) {
  if (!groupSettings[groupId]) {
    groupSettings[groupId] = { antiLink: true, allowedDomains: [], warnings: {} };
    saveSettings();
  }
  return groupSettings[groupId];
}
function getText(message) {
  const m = message.message || {};
  return m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId || "";
}
function containsLink(text) {
  return /(?:https?:\/\/|www\.|wa\.me\/|chat\.whatsapp\.com\/|whatsapp\.com\/channel\/|t\.me\/|bit\.ly\/|tinyurl\.com\/)[^\s]+/i.test(text);
}
function domainFrom(text) {
  const match = text.match(/(?:https?:\/\/)?(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(?:\/[^\s]*)?/i);
  return match ? match[1].toLowerCase() : "";
}
function isAllowed(text, allowedDomains) {
  const domain = domainFrom(text);
  return !!domain && allowedDomains.some(d => domain === d || domain.endsWith("." + d));
}
const logger = pino({ level: process.env.LOG_LEVEL || "info" });
let activeSock = null;
let waConnection = 'starting';

// Private pairing-code endpoint. Keep PAIR_API_KEY secret; this is for the account owner,
// not a public "pair anyone" service. Codes link the requesting WhatsApp account to this bot session.
const app = express();
// Render sits behind a trusted reverse proxy; enable one proxy hop so rate-limit
// middleware can safely read the client IP from X-Forwarded-For.
app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/api/pair", rateLimit({ windowMs: 60_000, limit: 3, standardHeaders: true, legacyHeaders: false }));
app.get("/api/status", (_req, res) => {
  const registered = Boolean(activeSock?.authState?.creds?.registered);
  res.json({
    backend: "online",
    whatsapp: waConnection,
    sessionLinked: registered,
    pairingAvailable: Boolean(activeSock && !registered && waConnection !== "close")
  });
});
app.post("/api/pair", async (req, res) => {
  const key = String(req.body?.key || "");
  if (!process.env.PAIR_API_KEY || key !== process.env.PAIR_API_KEY) {
    return res.status(401).json({ error: "Owner authorization required. Do not use this as a public pairing service." });
  }
  const number = String(req.body?.phone || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) return res.status(400).json({ error: "Enter an international number with country code (8–15 digits)." });
  if (!activeSock) {
    return res.status(503).json({ error: "WhatsApp socket has not initialized yet. Wait for the service to finish starting, then retry." });
  }
  if (activeSock.authState?.creds?.registered) {
    return res.status(409).json({ error: "This Render bot session is already linked to WhatsApp. It is running as a linked device and cannot issue another pairing code. To pair a fresh owner account, clear the saved auth_info session from the Render persistent disk and restart; this logs out the current linked account." });
  }
  if (waConnection === "close") {
    return res.status(503).json({ error: "WhatsApp connection is currently closed. Check Render logs for the disconnect reason, then retry after the bot reconnects." });
  }
  try {
    const code = await activeSock.requestPairingCode(number);
    res.json({ code, message: "Enter this code in WhatsApp > Linked devices > Link a device > Link with phone number. Keep it private." });
  } catch (e) {
    logger.error({ err: e }, "API pairing request failed");
    res.status(500).json({ error: "WhatsApp could not issue a pairing code. Check bot logs and try later." });
  }
});
const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => logger.info(`Pairing page/API listening on port ${port}`));

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    logger.warn("Could not fetch latest WhatsApp Web version; using library default.");
  }

  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["SHARIF ANTI-LINK BOT", "Chrome", "120.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });
  // Expose the live socket to the authenticated pairing endpoint.
  activeSock = sock;

  if (!sock.authState.creds.registered && PHONE_NUMBER) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PHONE_NUMBER);
        logger.info(`PAIRING CODE: ${code}`);
        logger.info("Open WhatsApp > Linked devices > Link a device > Link with phone number, then enter this code.");
      } catch (e) {
        logger.error({ err: e }, "Pairing code request failed. Check WHATSAPP_NUMBER (country code, digits only).");
      }
    }, 3000);
  } else if (!sock.authState.creds.registered) {
    logger.warn("Set WHATSAPP_NUMBER in Render Environment to request a pairing code.");
  }

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection) waConnection = connection;
    if (connection === "open") logger.info("WhatsApp connected successfully.");
    if (connection === "close") {
      const status = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = status !== DisconnectReason.loggedOut;
      logger.warn(`Connection closed. Reconnect: ${shouldReconnect}`);
      if (shouldReconnect) setTimeout(startBot, 5000);
      else logger.error("Logged out. Clear saved auth session and pair again.");
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe || !msg.key.remoteJid?.endsWith("@g.us")) continue;
        const groupId = msg.key.remoteJid;
        const sender = msg.key.participant || msg.key.remoteJid;
        const text = getText(msg).trim();
        if (!text) continue;

        const meta = await sock.groupMetadata(groupId);
        const participant = meta.participants.find(p => p.id === sender);
        const senderIsAdmin = participant?.admin === "admin" || participant?.admin === "superadmin";
        const botJid = sock.user?.id;
        const botParticipant = meta.participants.find(p => p.id === botJid || p.id === botJid?.split(":")[0] + "@s.whatsapp.net");
        const botIsAdmin = botParticipant?.admin === "admin" || botParticipant?.admin === "superadmin";
        const cfg = settingsFor(groupId);

        if (text.startsWith(PREFIX)) {
          const [command, ...args] = text.slice(PREFIX.length).trim().split(/\s+/);
          const cmd = (command || "").toLowerCase();
          if (!senderIsAdmin) {
            if (["antilink", "allowlink", "warnings"].includes(cmd)) {
              await sock.sendMessage(groupId, { text: "Only group admins can use moderation commands." }, { quoted: msg });
            }
            continue;
          }
          if (cmd === "antilink") {
            const value = (args[0] || "").toLowerCase();
            if (value === "on") cfg.antiLink = true;
            else if (value === "off") cfg.antiLink = false;
            else {
              await sock.sendMessage(groupId, { text: `Anti-link is ${cfg.antiLink ? "ON" : "OFF"}. Use ${PREFIX}antilink on/off` }, { quoted: msg });
              continue;
            }
            saveSettings();
            await sock.sendMessage(groupId, { text: `Anti-link ${value.toUpperCase()} for this group.` }, { quoted: msg });
          } else if (cmd === "allowlink") {
            const domain = (args[0] || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
            if (!domain || !domain.includes(".")) {
              await sock.sendMessage(groupId, { text: `Usage: ${PREFIX}allowlink example.com` }, { quoted: msg });
              continue;
            }
            if (!cfg.allowedDomains.includes(domain)) cfg.allowedDomains.push(domain);
            saveSettings();
            await sock.sendMessage(groupId, { text: `Allowed domain added: ${domain}` }, { quoted: msg });
          } else if (cmd === "unallowlink") {
            const domain = (args[0] || "").toLowerCase().replace(/^www\./, "");
            cfg.allowedDomains = cfg.allowedDomains.filter(d => d !== domain);
            saveSettings();
            await sock.sendMessage(groupId, { text: `Allowed domain removed: ${domain}` }, { quoted: msg });
          } else if (cmd === "warnings") {
            const target = args[0] ? args[0].replace(/[^\d]/g, "") + "@s.whatsapp.net" : sender;
            const count = cfg.warnings[target] || 0;
            await sock.sendMessage(groupId, { text: `Warnings: ${count}/${WARN_LIMIT}` }, { quoted: msg });
          } else if (cmd === "help") {
            await sock.sendMessage(groupId, { text:
              `SHARIF ANTI-LINK BOT\\n${PREFIX}antilink on/off\\n${PREFIX}allowlink domain.com\\n${PREFIX}unallowlink domain.com\\n${PREFIX}warnings [number]\\n${PREFIX}help`
            }, { quoted: msg });
          }
          continue;
        }

        if (!cfg.antiLink || senderIsAdmin || !containsLink(text) || isAllowed(text, cfg.allowedDomains)) continue;
        if (!botIsAdmin) {
          logger.warn(`Detected link in ${groupId}, but bot is not a group admin and cannot delete it.`);
          continue;
        }

        await sock.sendMessage(groupId, { delete: msg.key });
        cfg.warnings[sender] = (cfg.warnings[sender] || 0) + 1;
        saveSettings();
        const count = cfg.warnings[sender];
        await sock.sendMessage(groupId, {
          text: `@${sender.split("@")[0]} links are not allowed here. Warning ${count}/${WARN_LIMIT}.`,
          mentions: [sender]
        });

        if (count >= WARN_LIMIT) {
          try {
            await sock.groupParticipantsUpdate(groupId, [sender], "remove");
            delete cfg.warnings[sender];
            saveSettings();
            await sock.sendMessage(groupId, { text: `Member removed after ${WARN_LIMIT} anti-link warnings.` });
          } catch (e) {
            logger.error({ err: e }, "Could not remove repeat offender.");
          }
        }
      } catch (e) {
        logger.error({ err: e }, "Message moderation error");
      }
    }
  });
}

startBot().catch(err => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
