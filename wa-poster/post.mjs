// Roatan Tourism Tracker -> WhatsApp Channel poster (Baileys, self-hosted, free).
//
// It reads the "tomorrow" message the daily build already publishes
// (https://roatantourismtracker.online/manana.txt), checks it is for tomorrow,
// and posts it to the Channel through a linked WhatsApp device.
//
//   node post.mjs link                 link this machine once (QR, or pairing code with PAIR_PHONE)
//   node post.mjs channel-id <invite>  print the @newsletter ID for a channel invite link
//   node post.mjs send [--dry-run] [--force]
//
// Environment:
//   WHATSAPP_CHANNEL_ID  e.g. 120363xxxxxxxxxx@newsletter (same value as the GitHub secret)
//   PAIR_PHONE           optional, for `link`: your number in international format, digits only
//   AUTH_DIR             default ./auth   (the linked-device credentials: keep private)
//   SOURCE_URL           default https://roatantourismtracker.online/manana.txt
//   MARKER               default ./last_posted.txt

import makeWASocket, {
  Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState,
} from 'baileys'
import fs from 'node:fs'
import pino from 'pino'
import qrcode from 'qrcode-terminal'

const AUTH_DIR = process.env.AUTH_DIR || './auth'
const CHANNEL = (process.env.WHATSAPP_CHANNEL_ID || '').trim()
const SOURCE = process.env.SOURCE_URL || 'https://roatantourismtracker.online/manana.txt'
const MARKER = process.env.MARKER || './last_posted.txt'
const PAIR_PHONE = (process.env.PAIR_PHONE || '').replace(/\D/g, '')
const [mode, arg] = process.argv.slice(2)
const force = process.argv.includes('--force')
const dryRun = process.argv.includes('--dry-run')
const logger = pino({ level: 'warn' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

// Hard stop so a hung connection never leaves a cron job running.
setTimeout(() => fail('Timed out after 120 s.'), 120_000).unref()

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({
    auth: state, version, logger,
    browser: Browsers.ubuntu('Chrome'), // pairing codes need a standard browser name
    markOnlineOnConnect: false, syncFullHistory: false,
  })
  sock.ev.on('creds.update', saveCreds)

  return new Promise((resolve, reject) => {
    let asked = false
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        if (mode !== 'link') return reject(new Error('This machine is not linked. Run: node post.mjs link'))
        if (PAIR_PHONE && !asked) {
          asked = true
          await sleep(2000) // WhatsApp rejects a code request sent too soon after connecting
          let code
          try { code = await sock.requestPairingCode(PAIR_PHONE) } catch (e) {
            return reject(new Error(`WhatsApp refused the pairing-code request (${e?.message}). Try again, or link with the QR code (unset PAIR_PHONE).`))
          }
          console.log(`On your phone: WhatsApp > Linked devices > Link a device > Link with phone number instead, then enter: ${code}`)
        } else if (!PAIR_PHONE) {
          console.log('On your phone: WhatsApp > Linked devices > Link a device, then scan:')
          qrcode.generate(qr, { small: true })
        }
      }
      if (connection === 'open') resolve(sock)
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode
        // WhatsApp asks for one reconnect right after a new device is linked; that is normal.
        if (code === DisconnectReason.restartRequired) return connect().then(resolve, reject)
        if (code === DisconnectReason.loggedOut) {
          return reject(new Error(`Logged out by WhatsApp. Delete ${AUTH_DIR} and run: node post.mjs link`))
        }
        reject(lastDisconnect?.error || new Error(`Connection closed (code ${code})`))
      }
    })
  })
}

// Tomorrow's date in Roatan (UTC-6 all year, no daylight saving).
function tomorrowInRoatan() {
  const d = new Date(Date.now() - 6 * 3600_000)
  d.setUTCDate(d.getUTCDate() + 1)
  return { iso: d.toISOString().slice(0, 10), label: `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}` }
}

async function main() {
  if (mode === 'link') {
    const sock = await connect()
    console.log(`Linked. Credentials saved in ${AUTH_DIR} (keep this folder private).`)
    await sleep(5000) // let the first credential sync finish writing
    sock.end()
    return
  }

  if (mode === 'channel-id') {
    const invite = (arg || '').split('/').pop()
    if (!invite) fail('Usage: node post.mjs channel-id https://whatsapp.com/channel/XXXXXXXX')
    const sock = await connect()
    const meta = await sock.newsletterMetadata('invite', invite)
    console.log(meta ? `${meta.id}  ${meta.name || ''}` : 'Channel not found.')
    sock.end()
    return
  }

  if (mode !== 'send') fail('Usage: node post.mjs link | channel-id <invite link> | send [--dry-run] [--force]')
  if (!CHANNEL.endsWith('@newsletter')) fail('Set WHATSAPP_CHANNEL_ID to the channel ID ending in @newsletter.')

  const { iso, label } = tomorrowInRoatan()
  const last = fs.existsSync(MARKER) ? fs.readFileSync(MARKER, 'utf8').trim() : ''
  if (last === iso && !force) {
    console.log(`Already posted for ${iso}; not posting again.`)
    return
  }

  const res = await fetch(`${SOURCE}?t=${Date.now()}`, { cache: 'no-store' })
  if (!res.ok) fail(`Could not fetch ${SOURCE}: HTTP ${res.status}`)
  const text = (await res.text()).trim()
  // Refuse to post a stale file (for example, if the morning build failed).
  if (!new RegExp(`\\b${label}\\b`).test(text) && !force) {
    fail(`manana.txt is not for tomorrow (${label}); the daily build may have failed. Not posting.`)
  }

  console.log(text)
  if (dryRun) return console.log('\n--dry-run: not sending.')

  const sock = await connect()
  try {
    const sent = await sock.sendMessage(CHANNEL, { text })
    console.log(`Posted to ${CHANNEL} (message id ${sent?.key?.id}).`)
  } catch (e) {
    fail(`WhatsApp refused the post: ${e?.message || e}`)
  }
  await sleep(3000) // let the message leave before closing
  fs.writeFileSync(MARKER, iso + '\n')
  sock.end()
}

main().then(() => process.exit(0), (e) => fail(e?.message || String(e)))
