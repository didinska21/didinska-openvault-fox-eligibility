#!/usr/bin/env node
/**
 * OpenVault Fox — Eligibility Checker (Node.js; deps: ethers + undici)
 * =====================================================================
 * Hasil REA atas bundle LIVE https://openvault.art/fox
 * (3 Des 2026, index-CYAZJ486.js — lihat REA-FINDINGS.md):
 *
 * "Foxes" = NFT FREE mint OpenVault, supply 2.500, Ethereum mainnet.
 * Eligibility = sisa jatah mint per wallet (maks 3), dari 3 kredit:
 *   1) UMUR   — wallet >3 tahun + riwayat aktif (20 hari aktif,
 *               6 beli NFT / 10 swap, dihitung server)
 *   2) RIGGLE — pegang Riggle NFT teraktivasi
 *   3) PODA   — pegang Poda unlisted saat snapshot 2 Des 2026
 *
 * Protokol cek PERSIS seperti situsnya (terbukti live):
 *   POST https://openvault.art/api/fox/check
 *   Content-Type: application/json
 *   Body: {"wallet": "0xAlamat"}
 *   -> {wallet, chainId, phase, mintOpen, age{earned,...}, riggle{...},
 *       poda{...}, earned, alreadyMinted, walletCap, remaining, ...}
 *
 * TIDAK ADA signature login di alur ini — tidak ada nonce, tidak ada
 * SIWE, tidak ada header Authorization. "Connect wallet" di situs cuma
 * cara browser mengambil alamatmu. Karena itu script ini:
 *   - membaca private key dari pkey.txt HANYA untuk menurunkan
 *     alamat secara LOKAL (ethers.Wallet -> .address),
 *   - TIDAK PERNAH menandatangani apa pun (endpoint-nya tidak meminta),
 *   - TIDAK PERNAH mengirim key ke mana pun — yang dikirim ke server
 *     hanya alamat publik, persis seperti situsnya,
 *   - TIDAK memanggil /api/fox/claim dan TIDAK mengirim transaksi.
 * Bila suatu hari server mengubah alur dan meminta signature/auth,
 * panggilan akan gagal dan wallet itu divonis BELUM TAHU — script ini
 * tetap tidak akan menandatangani apa pun.
 *
 * Kenapa ethers (satu-satunya dependency): menurunkan alamat dari
 * private key memakai secp256k1 + Keccak-256. Menulis kripto itu
 * sendiri dari nol rawan salah senyap; ethers pustaka teraudit.
 * Derivasi diverifikasi di --selftest lawan vektor tes terkenal.
 *
 * Usage:
 *   npm install                                # sekali saja (ethers+undici)
 *   node check.js                              # baca pkey.txt di folder ini
 *   node check.js --file pkey.txt [--json] [--out hasil.txt]
 *   node check.js 0xAlamatPublik              # cek 1 alamat, tanpa key
 *   node check.js --selftest                   # tes offline
 *
 * Fitur run besar (v1.3.0): progress menurunkan alamat per 1.000 baris,
 * auto-retry untuk retryable/429/timeout (backoff 5/15/30/60 dtk,
 * --max-retry, --no-retry), rem jeda global saat banyak rate-limit,
 * proxy rotating opsional (--proxy-file / --proxy / FOX_PROXY /
 * --proxy-auto), dan hasil.txt HANYA berisi wallet ELIG (tersimpan
 * inkremental selama batch jalan; --all-results = perilaku lama).
 *
 * Exit code: 0 = ada ELIG & bersih · 1 = semua TIDAK · 2 = ada
 * BELUM TAHU / INVALID / ERROR.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { ProxyAgent, fetch as undiciFetch } from "undici";

// FOX_API_BASE = override khusus dev/uji (mis. menunjuk server lokal);
// pemakaian normal TIDAK perlu menyetel ini.
const API_BASE = process.env.FOX_API_BASE || "https://openvault.art";
const CHECK_PATH = "/api/fox/check";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

// ------------------------------------------------------------ parsing pkey.txt
// Satu key per baris. Format yang diterima:
//   <64 hex>  |  0x<64 hex>  |  label,<key>  |  label: <key>  |  label <key>
// Baris kosong & baris mulai # diabaikan. Baris rusak -> INVALID, dan yang
// dilaporkan HANYA nomor barisnya — isi baris (yang berisi key) tidak
// pernah dicetak/di-echo ke mana pun.
const KEY_RE = /(0x)?[0-9a-fA-F]{64}/;

// State parser dipakai bersama oleh versi sinkron & versi chunked —
// hasil keduanya dijamin identik (diuji di --selftest).
function newParseState() {
  return { entries: [], invalid: [], seen: new Map(), duplicates: 0 };
}
function parseLineInto(state, raw, line) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return;
  const m = trimmed.match(KEY_RE);
  if (!m) {
    state.invalid.push({ line });
    return;
  }
  const key = m[0];
  // label = teks sebelum key, dibersihkan dari pemisah , : dan spasi
  let label = trimmed.slice(0, m.index).replace(/[,:;\s]+$/, "").trim();
  if (label.length > 40) label = label.slice(0, 40);
  let address;
  try {
    address = new Wallet(key.startsWith("0x") ? key : "0x" + key).address;
  } catch {
    state.invalid.push({ line });
    return;
  }
  const low = address.toLowerCase();
  if (state.seen.has(low)) {
    state.duplicates++;
    return;
  }
  state.seen.set(low, state.entries.length);
  state.entries.push({ label, address, line });
}
function parseResult(state) {
  return { entries: state.entries, invalid: state.invalid, duplicates: state.duplicates };
}

export function parseWalletText(text) {
  const state = newParseState();
  String(text)
    .split(/\r?\n/)
    .forEach((raw, idx) => parseLineInto(state, raw, idx + 1));
  return parseResult(state);
}

// Hitung baris kandidat (bukan kosong / bukan komentar) dari teks mentah —
// penyebut Y untuk progress "menurunkan alamat: X/Y".
export function countCandidateLines(text) {
  return String(text)
    .split(/\r?\n/)
    .filter((raw) => {
      const t = raw.trim();
      return t && !t.startsWith("#");
    }).length;
}

// Versi chunked untuk file raksasa: proses per potongan baris lalu beri
// event loop napas (setImmediate) supaya baris progress benar-benar
// ter-flush ke layar, bukan menumpuk sampai parsing selesai.
// onProgress(processedCandidates, totalCandidates) dipanggil per potongan.
export async function parseWalletTextChunked(text, onProgress, chunkLines = 500) {
  const lines = String(text).split(/\r?\n/);
  const totalCandidates = countCandidateLines(text);
  const state = newParseState();
  let processed = 0;
  for (let start = 0; start < lines.length; start += chunkLines) {
    const end = Math.min(lines.length, start + chunkLines);
    for (let i = start; i < end; i++) {
      const t = lines[i].trim();
      if (t && !t.startsWith("#")) processed++;
      parseLineInto(state, lines[i], i + 1);
    }
    if (onProgress) onProgress(processed, totalCandidates);
    if (end < lines.length) await new Promise((r) => setImmediate(r));
  }
  return parseResult(state);
}

// ------------------------------------------------------------ proxy
// Konfigurasi proxy TIDAK PERNAH berisi kredensial di output: semua
// tampilan memakai maskProxy() (protokol//host:port saja).
// Format yang diterima per entri:
//   http://user:pass@host:port   (bentuk URL penuh)
//   host:port                    (tanpa auth -> http://host:port)
//   host:port:user:pass          (gaya sebagian provider)
export function normalizeProxy(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
      const u = new URL(s);
      if (!u.hostname || !u.port) return null;
      return s; // pertahankan string asli (toString() menambah "/" dsb)
    }
    const parts = s.split(":");
    if (parts.length === 2) {
      const [host, port] = parts;
      if (!host || !/^\d+$/.test(port)) return null;
      return `http://${host}:${port}`;
    }
    if (parts.length === 4) {
      const [host, port, user, pass] = parts;
      if (!host || !/^\d+$/.test(port) || !user) return null;
      return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    }
    return null;
  } catch {
    return null;
  }
}

// Samarkan proxy untuk tampilan: hanya protokol//host:port.
export function maskProxy(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}:${u.port}`;
  } catch {
    return "(proxy tidak valid)";
  }
}

// Parser proxies.txt: satu proxy per baris, # komentar. Baris rusak ->
// invalid (hanya nomor barisnya yang dilaporkan, isi tidak dicetak).
export function parseProxiesText(text) {
  const proxies = [];
  const invalid = [];
  String(text)
    .split(/\r?\n/)
    .forEach((raw, idx) => {
      const t = raw.trim();
      if (!t || t.startsWith("#")) return;
      const url = normalizeProxy(t);
      if (!url) invalid.push({ line: idx + 1 });
      else proxies.push({ url, display: maskProxy(url) });
    });
  return { proxies, invalid };
}

// Rotator round-robin: setiap percobaan request mengambil proxy
// berikutnya dengan ProxyAgent BARU (agent ditutup sesudah respons
// selesai dibaca — lihat requestJson). Agent per percobaan membuat
// rotasinya nyata per request (bukan per koneksi keep-alive yang
// dipakai ulang) dan jumlah socket tetap terbatas di run raksasa.
export class ProxyRotator {
  constructor(proxies) {
    this.proxies = proxies || []; // [{url, display}]
    this.idx = 0;
    this.active = false; // di-set true oleh mode direct/gateway/file; mode auto menyusul
  }
  get size() {
    return this.proxies.length;
  }
  // Ambil giliran berikutnya: {url, display, dispatcher} atau null (direct).
  next() {
    if (!this.active || !this.proxies.length) return null;
    const p = this.proxies[this.idx % this.proxies.length];
    this.idx++;
    return { ...p, dispatcher: new ProxyAgent(p.url) };
  }
  async closeAll() {
    // Agent per percobaan sudah ditutup per request; tidak ada yang
    // menggantung. Method ini dipertahankan untuk simetri pemanggil.
  }
}

// Pastikan tidak ada kredensial proxy yang bocor lewat pesan error:
// ganti setiap kemunculan URL proxy utuh / password-nya dengan masker.
export function sanitizeSecrets(text, rotator) {
  let out = String(text ?? "");
  if (rotator) {
    for (const p of rotator.proxies) {
      out = out.split(p.url).join(p.display);
      try {
        const u = new URL(p.url);
        const pass = decodeURIComponent(u.password || "");
        const user = decodeURIComponent(u.username || "");
        if (user && pass) out = out.split(`${user}:${pass}@`).join("***@");
        // Nilai pendek (<4) tidak diganti sendirian — rawan merusak teks.
        if (pass.length >= 4) out = out.split(pass).join("***");
        if (user.length >= 4) out = out.split(user).join("***");
      } catch {}
    }
  }
  return out;
}

// ------------------------------------------------------------ HTTP
// opts.proxyState = ProxyRotator (boleh null). Setiap PERCOBAAN memakai
// proxy giliran berikutnya (rotasi per attempt, termasuk retry).
async function requestJson(url, body, { timeoutMs = 20000, tries = 3, proxyState = null } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    const turn = proxyState ? proxyState.next() : null;
    try {
      const init = {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": UA },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      };
      const res = turn
        ? await undiciFetch(url, { ...init, dispatcher: turn.dispatcher })
        : await fetch(url, init);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      const ra = res.headers.get ? res.headers.get("retry-after") : null;
      return { status: res.status, ok: res.ok, json, raw: text.slice(0, 300), retryAfter: ra };
    } catch (e) {
      e.message = sanitizeSecrets(e.message, proxyState);
      last = e;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    } finally {
      // Agent per percobaan: tutup sesudah respons selesai diproses
      // (atau gagal) supaya socket tidak menumpuk & proses exit bersih.
      if (turn) {
        try {
          await turn.dispatcher.close();
        } catch {}
      }
    }
  }
  throw last;
}

// ------------------------------------------------------------ logika vonis
// Mengikuti kode situsnya (im()/gt()/Jr() di bundle):
//   remaining > 0  -> bisa mint (ELIG)
//   remaining == 0 -> tidak ada jatah (TIDAK)
//   ada retryable  -> bacaan server belum final (BELUM TAHU)
//   blocked        -> ter-link wallet lain, tidak bisa mint (TIDAK + catatan)
export function judge(res) {
  if (!res || typeof res !== "object") {
    return { status: "BELUM TAHU", remaining: null, detail: "respons tidak valid" };
  }
  const retryable =
    res.retryable === true ||
    (res.age && res.age.retryable === true) ||
    (res.mintState && res.mintState.retryable === true);
  const remaining = Number.isSafeInteger(res.remaining) ? res.remaining : null;
  const credits = {
    age: res.age && typeof res.age.earned === "boolean" ? res.age.earned : null,
    riggle:
      res.riggle && typeof res.riggle.earned === "boolean" ? res.riggle.earned : null,
    poda: res.poda && typeof res.poda.earned === "boolean" ? res.poda.earned : null,
  };
  const out = {
    remaining,
    credits,
    earned: Number.isSafeInteger(res.earned) ? res.earned : null,
    alreadyMinted: Number.isSafeInteger(res.alreadyMinted) ? res.alreadyMinted : null,
    walletCap: Number.isSafeInteger(res.walletCap) ? res.walletCap : null,
    mintOpen: typeof res.mintOpen === "boolean" ? res.mintOpen : null,
    phase: typeof res.phase === "string" ? res.phase : null,
    blocked: res.blocked === true,
    linked: Number.isSafeInteger(res.linked) ? res.linked : null,
  };
  if (retryable) {
    return { ...out, status: "BELUM TAHU", detail: "server: bacaan belum final (retryable), coba lagi" };
  }
  if (remaining === null) {
    return { ...out, status: "BELUM TAHU", detail: "field remaining tidak ada di respons" };
  }
  if (out.blocked) {
    return {
      ...out,
      status: "TIDAK",
      detail: `blocked — wallet ter-link ke ${out.linked ?? "?"} wallet lain`,
    };
  }
  if (remaining > 0) {
    return { ...out, status: "ELIG", detail: `sisa mint ${remaining}` };
  }
  return { ...out, status: "TIDAK", detail: "tidak ada kredit yang earned" };
}

async function checkAddress(address, opts) {
  const r = await requestJson(API_BASE + CHECK_PATH, { wallet: address }, opts);
  if (!r.ok) {
    const msg =
      (r.json && (r.json.error || r.json.message)) || `HTTP ${r.status}`;
    return {
      address,
      verdict: { status: "BELUM TAHU", remaining: null, detail: String(msg) },
      raw: r.json || null,
      httpStatus: r.status,
      retryAfter: r.retryAfter || null,
    };
  }
  return { address, verdict: judge(r.json), raw: r.json, httpStatus: r.status, retryAfter: r.retryAfter || null };
}

// ------------------------------------------------------------ auto-retry
// Klasifikasi murni: apakah hasil satu percobaan layak di-retry?
//   'ratelimit' — HTTP 429 / pesan "too many" / "rate limit"
//   'retryable' — server bilang bacaan belum final (flag retryable)
//   'network'   — error jaringan / timeout (percobaan melempar error)
//   null        — vonis final, jangan retry
export function classifyRetry({ httpStatus = null, raw = null, verdict = null, errorMessage = null } = {}) {
  if (errorMessage) return "network";
  const msg = String((raw && (raw.error || raw.message)) || (verdict && verdict.detail) || "");
  if (httpStatus === 429 || /too many|rate[\s-]*limit/i.test(msg)) return "ratelimit";
  if (
    raw &&
    (raw.retryable === true ||
      (raw.age && raw.age.retryable === true) ||
      (raw.mintState && raw.mintState.retryable === true))
  ) {
    return "retryable";
  }
  return null;
}

// Backoff bertingkat untuk retry ke-k (1-based): 5, 15, 30, 60, 60, ...
export function backoffSeconds(retryIndex) {
  const table = [5, 15, 30, 60];
  return table[Math.min(Math.max(retryIndex, 1), table.length) - 1] ?? 60;
}

function parseRetryAfterSeconds(v) {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.min(n, 120);
  const t = Date.parse(v);
  if (Number.isFinite(t)) return Math.max(0, Math.min(120, Math.round((t - Date.now()) / 1000)));
  return null;
}

// Rem global rate-limit: >=3 respons ratelimit dalam 60 dtk memicu SATU
// jeda bersama 30 dtk. Jeda tidak tumpang tindih dan tidak beruntun
// tanpa cek di antaranya (hits dibersihkan sesudah jeda, jeda berikutnya
// butuh hits baru + minimal 30 dtk sejak jeda terakhir mulai).
export function createGlobalBrake({ onPause = null, now = () => Date.now(), pauseMs = 30000 } = {}) {
  return {
    hits: [],
    pausePromise: null,
    lastPauseAt: 0,
    noteRateLimit() {
      const t = now();
      this.hits = this.hits.filter((h) => t - h < 60000);
      this.hits.push(t);
      if (this.hits.length >= 3 && !this.pausePromise && t - this.lastPauseAt >= 30000) {
        this.lastPauseAt = t;
        this.hits = [];
        if (onPause) onPause();
        this.pausePromise = new Promise((r) => setTimeout(r, pauseMs)).then(() => {
          this.pausePromise = null;
        });
      }
    },
    async waitIfPausing() {
      if (this.pausePromise) await this.pausePromise;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cek satu alamat DENGAN auto-retry. ctx:
//   {timeoutMs, tries, proxyState, maxRetry, brake, onRetryLine(kind, retryNo, waitSec, address)}
// Vonis akhir sesudah retry habis tetap BELUM TAHU (tidak ditebak TIDAK),
// detailnya menyebut jumlah retry yang sudah dicoba.
async function checkWithRetry(address, ctx) {
  const maxRetry = ctx.maxRetry ?? 0;
  let attempt = 0;
  while (true) {
    if (ctx.brake) await ctx.brake.waitIfPausing();
    let result = null;
    let thrown = null;
    try {
      result = await checkAddress(address, ctx);
    } catch (e) {
      thrown = e;
    }
    const kind = thrown
      ? classifyRetry({ errorMessage: thrown.message })
      : classifyRetry({ httpStatus: result.httpStatus, raw: result.raw, verdict: result.verdict });
    if (!kind || attempt >= maxRetry) {
      if (thrown) {
        return {
          address,
          verdict: {
            status: "BELUM TAHU",
            remaining: null,
            credits: {},
            detail:
              `jaringan: ${sanitizeSecrets(thrown.message, ctx.proxyState)}` +
              (attempt > 0 ? ` (sudah retry ${attempt} kali)` : ""),
          },
          raw: null,
        };
      }
      if (kind && attempt > 0) {
        result.verdict = {
          ...result.verdict,
          detail: `${result.verdict.detail || kind} (sudah retry ${attempt} kali)`,
        };
      }
      return result;
    }
    attempt++;
    if (kind === "ratelimit" && ctx.brake) ctx.brake.noteRateLimit();
    let wait = backoffSeconds(attempt);
    const ra = !thrown && result ? parseRetryAfterSeconds(result.retryAfter) : null;
    if (ra !== null) wait = Math.max(wait, ra);
    if (ctx.onRetryLine) ctx.onRetryLine(kind, attempt, wait, address);
    await sleep(wait * 1000);
  }
}

// ------------------------------------------------------------ format hasil
const yn = (b) => (b === true ? "ELIG" : b === false ? "TIDAK" : "?");
export const TXT_HEADER =
  "sisa mint | address | status | umur elig/tidak | riggle elig/tidak | poda elig/tidak";

export function formatTxtRow(r) {
  const v = r.verdict;
  return [
    v.remaining ?? "?",
    r.address,
    v.status,
    yn(v.credits?.age),
    yn(v.credits?.riggle),
    yn(v.credits?.poda),
  ].join(" | ");
}

export function sortResults(results) {
  // ELIG dulu (sisa mint terbanyak), lalu TIDAK, lalu BELUM TAHU;
  // sesama grup: urutan file asli (stable, pakai indeks asal).
  const rank = (s) => (s === "ELIG" ? 0 : s === "TIDAK" ? 1 : 2);
  return results
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const d =
        rank(a.r.verdict.status) - rank(b.r.verdict.status) ||
        (b.r.verdict.remaining ?? -1) - (a.r.verdict.remaining ?? -1) ||
        a.i - b.i;
      return d;
    })
    .map(({ r }) => r);
}

// Isi file .txt: secara default HANYA baris ELIG (yang tidak elig dibuang
// dari hasil, sesuai permintaan Bos). allResults=true mengembalikan
// perilaku lama (semua vonis ikut tertulis).
export function formatTxtContent(sorted, { allResults = false } = {}) {
  const rows = allResults ? sorted : sorted.filter((r) => r.verdict.status === "ELIG");
  return [TXT_HEADER, ...rows.map(formatTxtRow)].join("\n") + "\n";
}

function writeResultFile(file, sorted, { allResults = false } = {}) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".json") {
    fs.writeFileSync(
      file,
      JSON.stringify(
        sorted.map((r) => ({
          address: r.address,
          label: r.label || "",
          status: r.verdict.status,
          remaining: r.verdict.remaining,
          earned: r.verdict.earned,
          alreadyMinted: r.verdict.alreadyMinted,
          walletCap: r.verdict.walletCap,
          mintOpen: r.verdict.mintOpen,
          phase: r.verdict.phase,
          credits: r.verdict.credits,
          detail: r.verdict.detail || "",
        })),
        null,
        2,
      ) + "\n",
    );
  } else if (ext === ".csv") {
    const rows = [
      "remaining,address,status,age,riggle,poda,earned,already_minted,label,detail",
      ...sorted.map((r) =>
        [
          r.verdict.remaining ?? "",
          r.address,
          r.verdict.status,
          yn(r.verdict.credits?.age),
          yn(r.verdict.credits?.riggle),
          yn(r.verdict.credits?.poda),
          r.verdict.earned ?? "",
          r.verdict.alreadyMinted ?? "",
          JSON.stringify(r.label || ""),
          JSON.stringify(r.verdict.detail || ""),
        ].join(","),
      ),
    ];
    fs.writeFileSync(file, rows.join("\n") + "\n");
  } else {
    fs.writeFileSync(file, formatTxtContent(sorted, { allResults }));
  }
  return file;
}

// ------------------------------------------------------------ batch runner
async function runBatch(
  items,
  {
    concurrency = 3,
    progress = true,
    jsonOut = false,
    timeoutMs,
    tries,
    maxRetry = 0,
    brake = null,
    proxyState = null,
    onFinalResult = null,
  },
) {
  const total = items.length;
  const results = new Array(total);
  let done = 0;
  let next = 0;
  let lastProgressAt = Date.now();
  const logProgress = (msg) => {
    if (!progress) return;
    if (jsonOut) console.error(msg);
    else console.log(msg);
  };
  const heartbeat = setInterval(() => {
    if (Date.now() - lastProgressAt >= 10000 && done < total) {
      const msg = `... masih jalan: ${done}/${total} selesai, ${Math.min(concurrency, total - done)} sedang dicek`;
      if (jsonOut) console.error(msg);
      else if (progress) console.log(msg);
      lastProgressAt = Date.now();
    }
  }, 5000);
  heartbeat.unref?.();
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= total) return;
      const item = items[i];
      const r = await checkWithRetry(item.address, {
        timeoutMs,
        tries,
        proxyState,
        maxRetry,
        brake,
        onRetryLine: (kind, retryNo, waitSec, address) => {
          lastProgressAt = Date.now();
          logProgress(
            `[${done + 1}/${total}] ${address} — server sibuk (${kind === "ratelimit" ? "429/rate-limit" : kind}), retry ${retryNo}/${maxRetry} dalam ${waitSec} dtk...`,
          );
        },
      });
      r.label = item.label || "";
      results[i] = r;
      done++;
      lastProgressAt = Date.now();
      // Simpan inkremental: dipanggil HANYA sesudah vonis final wallet ini
      // (retry sudah selesai), bukan per percobaan.
      if (onFinalResult) {
        try {
          onFinalResult(r);
        } catch {}
      }
      const v = r.verdict;
      const creditsTxt = v.credits
        ? `umur=${yn(v.credits.age)} riggle=${yn(v.credits.riggle)} poda=${yn(v.credits.poda)}`
        : "";
      logProgress(
        `[${done}/${total}] ${r.address} — ${v.status}${v.remaining != null ? ` · sisa mint ${v.remaining}` : ""}${creditsTxt ? ` · ${creditsTxt}` : ""}${v.detail && v.status === "BELUM TAHU" ? ` · ${v.detail}` : ""}`,
      );
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, total) }, () => worker()),
    );
  } finally {
    clearInterval(heartbeat);
  }
  return results;
}

// ------------------------------------------------------------ selftest
function selftest() {
  // 1) Derivasi alamat lawan vektor tes terkenal (BUKAN key siapa pun):
  //    pvkey 0x00..01 -> 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf
  //    pvkey 0x00..02 -> 0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF
  const v1 = new Wallet(
    "0x0000000000000000000000000000000000000000000000000000000000000001",
  ).address;
  console.assert(v1 === "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf", v1);
  const v2 = new Wallet(
    "0x0000000000000000000000000000000000000000000000000000000000000002",
  ).address;
  console.assert(v2 === "0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF", v2);

  // 2) Parser pkey.txt: bare, label koma, label titik-dua, komentar,
  //    duplikat (key sama ditulis ulang), baris rusak.
  const sample = [
    "# komentar",
    "",
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    "utama, 0000000000000000000000000000000000000000000000000000000000000002",
    "cadangan: 0x0000000000000000000000000000000000000000000000000000000000000001",
    "baris ini rusak tanpa key",
  ].join("\n");
  const p = parseWalletText(sample);
  console.assert(p.entries.length === 2, JSON.stringify(p.entries.length));
  console.assert(p.entries[0].address === v1, p.entries[0]);
  console.assert(p.entries[1].address === v2 && p.entries[1].label === "utama", p.entries[1]);
  console.assert(p.duplicates === 1, p.duplicates);
  console.assert(p.invalid.length === 1 && p.invalid[0].line === 6, JSON.stringify(p.invalid));

  // 3) Vonis dari contoh respons ASLI hasil probe live (3 Des 2026):
  const liveElig = {
    wallet: v1, chainId: 1, phase: "checker", mintOpen: false,
    age: { earned: true, used: false, usable: true, retryable: false },
    riggle: { earned: false, used: false, usable: false, retryable: false },
    poda: { earned: false, used: false, usable: false, retryable: false },
    mintState: { retryable: false },
    earned: 1, alreadyMinted: 0, walletCap: 3, remaining: 1, retryable: false,
  };
  const j1 = judge(liveElig);
  console.assert(j1.status === "ELIG" && j1.remaining === 1 && j1.credits.age === true, j1);
  const liveTidak = { ...liveElig, age: { ...liveElig.age, earned: false }, earned: 0, remaining: 0 };
  console.assert(judge(liveTidak).status === "TIDAK", judge(liveTidak));
  const liveRetry = { ...liveElig, retryable: true };
  console.assert(judge(liveRetry).status === "BELUM TAHU", judge(liveRetry));
  const liveBlocked = { ...liveTidak, blocked: true, linked: 4 };
  const jb = judge(liveBlocked);
  console.assert(jb.status === "TIDAK" && /blocked/.test(jb.detail), jb);

  // 4) Formatter + sortir: ELIG (sisa terbesar) di atas.
  const rows = [
    { address: "0xAAA", verdict: judge(liveTidak) },
    { address: "0xBBB", verdict: j1 },
    { address: "0xCCC", verdict: judge(liveRetry) },
  ];
  const sorted = sortResults(rows);
  console.assert(sorted[0].address === "0xBBB" && sorted[2].address === "0xCCC", sorted.map((r) => r.address));
  // Default .txt = HANYA ELIG (TIDAK & BELUM TAHU dibuang dari hasil):
  const txt = formatTxtContent(sorted);
  console.assert(txt.startsWith(TXT_HEADER), txt);
  const txtLines = txt.trimEnd().split("\n");
  console.assert(txtLines.length === 2, txt); // header + 1 baris ELIG saja
  console.assert(txtLines[1].startsWith("1 | 0xBBB | ELIG"), txt);
  console.assert(!txt.includes("0xAAA") && !txt.includes("0xCCC"), txt);
  // --all-results = perilaku lama (semua vonis tertulis):
  const txtAll = formatTxtContent(sorted, { allResults: true });
  console.assert(txtAll.trimEnd().split("\n").length === 4, txtAll);
  console.assert(txtAll.includes("0xAAA") && txtAll.includes("0xCCC"), txtAll);

  console.log("SELFTEST OK — derivasi alamat (2 vektor) + parser pkey.txt + vonis + formatter cocok ✔");
  return 0;
}

// Selftest async: parser chunked, klasifikasi retry, rem global, proxy.
// Dipisah dari selftest() sinkron supaya jalur lama tidak berubah.
async function selftestAsync() {
  // 5) Parser chunked == parser sinkron (entries/invalid/duplicates sama),
  //    dan progress melaporkan kandidat yang naik sampai total.
  const sample = [
    "# komentar",
    "",
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    "utama, 0000000000000000000000000000000000000000000000000000000000000002",
    "cadangan: 0x0000000000000000000000000000000000000000000000000000000000000001",
    "baris ini rusak tanpa key",
    "0x0000000000000000000000000000000000000000000000000000000000000003",
  ].join("\n");
  const syncRes = parseWalletText(sample);
  const progressCalls = [];
  const chunkRes = await parseWalletTextChunked(
    sample,
    (done, total) => progressCalls.push([done, total]),
    2,
  );
  console.assert(JSON.stringify(chunkRes.entries) === JSON.stringify(syncRes.entries), "chunked entries beda");
  console.assert(JSON.stringify(chunkRes.invalid) === JSON.stringify(syncRes.invalid), "chunked invalid beda");
  console.assert(chunkRes.duplicates === syncRes.duplicates, "chunked duplicates beda");
  console.assert(countCandidateLines(sample) === 5, countCandidateLines(sample));
  console.assert(progressCalls.length > 0 && progressCalls[progressCalls.length - 1][0] === 5, JSON.stringify(progressCalls));

  // 6) Klasifikasi retry (murni, offline):
  console.assert(classifyRetry({ httpStatus: 429, raw: {}, verdict: null }) === "ratelimit");
  console.assert(classifyRetry({ httpStatus: 400, raw: { error: "Too many requests, slow down" }, verdict: null }) === "ratelimit");
  console.assert(classifyRetry({ httpStatus: 200, raw: { retryable: true }, verdict: null }) === "retryable");
  console.assert(classifyRetry({ httpStatus: 200, raw: { age: { retryable: true } }, verdict: null }) === "retryable");
  console.assert(classifyRetry({ errorMessage: "The operation was aborted due to timeout" }) === "network");
  console.assert(classifyRetry({ httpStatus: 200, raw: { retryable: false }, verdict: { status: "TIDAK" } }) === null);
  console.assert(backoffSeconds(1) === 5 && backoffSeconds(2) === 15 && backoffSeconds(3) === 30 && backoffSeconds(4) === 60 && backoffSeconds(9) === 60);

  // 7) Rem global: 3 hits dalam 60 dtk -> tepat 1 jeda; hits dibersihkan.
  let pauses = 0;
  let fakeNow = 1000000;
  const brake = createGlobalBrake({ onPause: () => pauses++, now: () => fakeNow, pauseMs: 50 });
  brake.noteRateLimit();
  brake.noteRateLimit();
  console.assert(pauses === 0 && !brake.pausePromise, "jeda terlalu dini");
  brake.noteRateLimit();
  console.assert(pauses === 1 && !!brake.pausePromise, "jeda tidak terpicu");
  brake.noteRateLimit(); // selama jeda: tidak boleh jeda tumpang tindih
  console.assert(pauses === 1, "jeda tumpang tindih");
  await brake.waitIfPausing();

  // 8) Proxy: normalisasi 3 format + format rusak, masking kredensial.
  console.assert(normalizeProxy("http://user:pass@127.0.0.1:8080") === "http://user:pass@127.0.0.1:8080");
  console.assert(normalizeProxy("127.0.0.1:8080") === "http://127.0.0.1:8080");
  console.assert(normalizeProxy("127.0.0.1:8080:myuser:mypass") === "http://myuser:mypass@127.0.0.1:8080");
  console.assert(normalizeProxy("bukan-proxy") === null);
  console.assert(normalizeProxy("127.0.0.1:abc") === null);
  console.assert(maskProxy("http://user:pass@127.0.0.1:8080") === "http://127.0.0.1:8080");
  const pp = parseProxiesText("# contoh\nhttp://userDUMMY:passDUMMY@127.0.0.1:9001\n127.0.0.1:9002\nrusak total\n");
  console.assert(pp.proxies.length === 2 && pp.invalid.length === 1 && pp.invalid[0].line === 4, JSON.stringify(pp.invalid));
  const rot = new ProxyRotator(pp.proxies);
  rot.active = true;
  const cleaned = sanitizeSecrets("gagal via http://userDUMMY:passDUMMY@127.0.0.1:9001 (passDUMMY)", rot);
  console.assert(!cleaned.includes("userDUMMY") && !cleaned.includes("passDUMMY"), cleaned);
  console.assert(cleaned.includes("http://127.0.0.1:9001"), cleaned);
  await rot.closeAll();

  console.log("SELFTEST OK — parser chunked + klasifikasi retry + rem global + parser/masking proxy cocok ✔");
  return 0;
}

// ------------------------------------------------------------ main
function usage() {
  console.log(`OpenVault Fox — Eligibility Checker (free mint Foxes, Ethereum)

Pakai:
  node check.js [--file pkey.txt] [--json] [--out hasil.txt]
                [--concurrency 3] [--no-progress] [--no-sort] [--no-out]
                [--all-results] [--max-retry 4] [--no-retry]
                [--proxy-file proxies.txt] [--proxy <url>] [--proxy-auto]
                [--no-proxy]
  node check.js 0xAlamatPublik [--json]     # cek 1 alamat, tanpa key
  node check.js --selftest

pkey.txt = satu private key per baris (hex 64, 0x boleh),
atau "label,pvkey" / "label: pvkey". Key HANYA dipakai menurunkan
alamat secara lokal — tidak ditandatangani, tidak dikirim ke server.
File besar: progress "menurunkan alamat: X/Y" jalan selama parsing,
lalu progress cek [i/N] per wallet.

Hasil batch otomatis tersimpan ke hasil.txt (kecuali --no-out);
--out <nama.txt|csv|json> menggantikan nama default itu.
File .txt HANYA berisi wallet ELIG — yang TIDAK/BELUM TAHU dibuang
dari hasil. --all-results = tulis semua vonis seperti perilaku lama.
Selama batch, hasil.txt default ditulis INKREMENTAL: setiap ELIG
langsung ditambahkan, jadi run yang terputus tidak kehilangan yang
sudah ketemu. Ekspor .csv/.json & --json selalu memuat semua hasil.

Auto-retry: respons retryable / HTTP 429 / "too many" / timeout /
error jaringan diulang otomatis dengan backoff 5/15/30/60 dtk
(menghormati Retry-After), maks --max-retry kali (default 4).
--no-retry mematikan. Banyak rate-limit bersamaan memicu jeda
global 30 dtk untuk semua worker.

Proxy (opsional, default nonaktif): --proxy-file proxies.txt =
rotasi round-robin per percobaan; --proxy <url> / env FOX_PROXY =
satu gateway rotating; --proxy-auto = mulai direct, proxy baru
aktif sesudah rate-limit global pertama. --no-proxy memaksa direct.
Kredensial proxy tidak pernah dicetak (yang tampil host:port saja).

HASIL batch terurut: ELIG dulu (sisa mint terbanyak), lalu TIDAK,
lalu BELUM TAHU. --no-sort = urutan file asli.
Kolom hasil.txt: ${TXT_HEADER}`);
}

const isEvmAddress = (s) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s.trim());

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) {
    const a = selftest();
    const b = await selftestAsync();
    return a || b;
  }
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return 2;
  }
  const jsonOut = args.includes("--json");
  const progress = !args.includes("--no-progress");
  const noSort = args.includes("--no-sort");
  const noOut = args.includes("--no-out");
  const allResults = args.includes("--all-results");
  const ci = args.indexOf("--concurrency");
  let concurrency = ci >= 0 ? parseInt(args[ci + 1], 10) : 3;
  if (!Number.isFinite(concurrency) || concurrency < 1) concurrency = 3;
  if (concurrency > 10) concurrency = 10;
  const oi = args.indexOf("--out");
  const outExplicit = oi >= 0;
  const outFile = outExplicit ? args[oi + 1] : "hasil.txt";
  const fi = args.indexOf("--file");
  let walletFile = fi >= 0 ? args[fi + 1] : null;

  // ---- retry: --max-retry <n> (default 4), --no-retry = 0
  let maxRetry = 4;
  const mi = args.indexOf("--max-retry");
  if (mi >= 0) {
    const n = parseInt(args[mi + 1], 10);
    if (Number.isFinite(n) && n >= 0) maxRetry = Math.min(n, 10);
  }
  if (args.includes("--no-retry")) maxRetry = 0;

  // ---- proxy: kumpulkan sumber (file / gateway / env), mode auto/direct
  const noProxy = args.includes("--no-proxy");
  const proxyAuto = args.includes("--proxy-auto");
  let proxyList = [];
  let proxySourceLabel = null;
  const pfi = args.indexOf("--proxy-file");
  const proxyFile = pfi >= 0 ? args[pfi + 1] : null;
  const pi = args.indexOf("--proxy");
  const proxySingle = pi >= 0 ? args[pi + 1] : process.env.FOX_PROXY || null;
  if (!noProxy) {
    if (proxyFile) {
      const pfPath = path.resolve(proxyFile);
      if (!fs.existsSync(pfPath)) {
        console.error(`File proxy tidak ditemukan: ${proxyFile}`);
        return 2;
      }
      const parsed = parseProxiesText(fs.readFileSync(pfPath, "utf8"));
      for (const inv of parsed.invalid) {
        console.error(`INVALID: baris ${inv.line} di ${proxyFile} bukan proxy yang valid (isi baris tidak ditampilkan).`);
      }
      proxyList = parsed.proxies;
      proxySourceLabel = `rotating dari ${proxyFile} (${proxyList.length} proxy)`;
    } else if (proxySingle) {
      const url = normalizeProxy(proxySingle);
      if (!url) {
        console.error(`Nilai --proxy / FOX_PROXY bukan proxy yang valid (nilainya tidak ditampilkan).`);
        return 2;
      }
      proxyList = [{ url, display: maskProxy(url) }];
      proxySourceLabel = `gateway rotating (${maskProxy(url)})`;
    }
  }
  const rotator = new ProxyRotator(proxyList);
  // Mode: nonaktif (tanpa konfigurasi / --no-proxy) | aktif langsung | auto
  let proxyMode = "nonaktif";
  if (!noProxy && proxyList.length) {
    if (proxyAuto) proxyMode = "auto (direct dulu, proxy saat rate-limit)";
    else {
      proxyMode = proxySourceLabel;
      rotator.active = true;
    }
  }
  const sayInfo = (msg) => {
    // Info non-progress (mode proxy dsb): selalu tampil kecuali --json -> stderr.
    if (jsonOut) console.error(msg);
    else console.log(msg);
  };
  const sayProgress = (msg) => {
    if (!progress) return;
    if (jsonOut) console.error(msg);
    else console.log(msg);
  };

  // Rem global + aktivasi proxy-auto pada jeda global pertama.
  let proxyAutoAnnounced = false;
  const brake = createGlobalBrake({
    onPause: () => {
      sayProgress(`banyak rate-limit — jeda global 30 dtk...`);
      if (proxyMode.startsWith("auto") && !rotator.active) {
        rotator.active = true;
        proxyAutoAnnounced = true;
        sayInfo(`rate-limit terdeteksi — proxy diaktifkan untuk sisa run (mode auto).`);
      }
    },
  });

  // Mode alamat publik tunggal: posisional 0x... atau --address
  let singleAddress = null;
  const ai = args.indexOf("--address");
  if (ai >= 0) singleAddress = args[ai + 1] || null;
  if (!singleAddress) {
    const pos = args.find((a) => isEvmAddress(a));
    if (pos) singleAddress = pos;
  }
  if (!walletFile && !singleAddress) {
    // Nilai yang sudah dikonsumsi flag lain (--out, --proxy-file, ...)
    // BUKAN file wallet posisional — jangan ditelan sebagai pkey.txt.
    const consumed = new Set();
    for (const f of ["--file", "--out", "--proxy", "--proxy-file", "--address", "--concurrency", "--max-retry"]) {
      const ix = args.indexOf(f);
      if (ix >= 0 && args[ix + 1]) consumed.add(args[ix + 1]);
    }
    const posFile = args.find(
      (a) => /\.(txt|csv|json)$/i.test(a) && !a.startsWith("-") && !consumed.has(a),
    );
    if (posFile) walletFile = posFile;
  }

  const finish = (results, meta) => {
    const sorted = noSort ? results : sortResults(results);
    const elig = results.filter((r) => r.verdict.status === "ELIG").length;
    const tidak = results.filter((r) => r.verdict.status === "TIDAK").length;
    const tahu = results.filter((r) => r.verdict.status === "BELUM TAHU").length;
    const totalRemaining = results.reduce((s, r) => s + (r.verdict.remaining || 0), 0);
    let savedPath = null;
    let saveError = null;
    if (!noOut) {
      try {
        writeResultFile(outFile, sorted, { allResults });
        savedPath = path.resolve(outFile);
      } catch (e) {
        saveError = sanitizeSecrets(e.message, rotator);
      }
    }
    const outIsTxt = !/\.json$/i.test(outFile) && !/\.csv$/i.test(outFile);
    if (jsonOut) {
      console.log(
        JSON.stringify(
          {
            summary: {
              checked: results.length,
              elig,
              tidak,
              belumTahu: tahu,
              invalid: meta.invalidCount || 0,
              duplicatesSkipped: meta.duplicates || 0,
              totalRemaining,
              saved: savedPath,
            },
            results: sorted.map((r) => ({
              address: r.address,
              label: r.label || "",
              status: r.verdict.status,
              remaining: r.verdict.remaining,
              earned: r.verdict.earned,
              alreadyMinted: r.verdict.alreadyMinted,
              walletCap: r.verdict.walletCap,
              mintOpen: r.verdict.mintOpen,
              phase: r.verdict.phase,
              credits: r.verdict.credits || null,
              detail: r.verdict.detail || "",
            })),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`\n${TXT_HEADER}`);
      for (const r of sorted) console.log(formatTxtRow(r));
      console.log(
        `\nRINGKASAN: dicek ${results.length} · ELIG ${elig} · TIDAK ${tidak} · BELUM TAHU ${tahu}` +
          (meta.invalidCount ? ` · INVALID ${meta.invalidCount}` : "") +
          (meta.duplicates ? ` · duplikat dilewati ${meta.duplicates}` : "") +
          ` · total sisa mint ${totalRemaining}`,
      );
      if (meta.phaseNote) console.log(meta.phaseNote);
      if (saveError) console.log(`Hasil TIDAK tersimpan: gagal tulis ${outFile} — ${saveError}`);
      else if (savedPath) {
        console.log(`Hasil tersimpan: ${savedPath}`);
        if (outIsTxt && !allResults) {
          console.log(`hasil.txt hanya berisi yang ELIG: ${elig} baris (yang TIDAK/BELUM TAHU dibuang dari hasil; pakai --all-results bila mau semua).`);
        }
      }
    }
    if (saveError) return 2;
    if (tahu > 0 || (meta.invalidCount || 0) > 0) return 2;
    if (elig > 0) return 0;
    return 1;
  };

  // ---- mode alamat tunggal (publik, tanpa key)
  if (singleAddress && !walletFile) {
    if (!isEvmAddress(singleAddress)) {
      console.error(`Alamat tidak valid: harus 0x + 40 hex.`);
      return 2;
    }
    sayInfo(`Proxy: ${proxyMode}`);
    const r = await checkWithRetry(singleAddress.trim(), {
      timeoutMs: 30000,
      tries: 3,
      proxyState: rotator,
      maxRetry,
      brake,
      onRetryLine: (kind, retryNo, waitSec, address) =>
        sayProgress(`${address} — server sibuk (${kind === "ratelimit" ? "429/rate-limit" : kind}), retry ${retryNo}/${maxRetry} dalam ${waitSec} dtk...`),
    });
    r.label = "";
    const v = r.verdict;
    const code = finish([r], {});
    if (!jsonOut && r.raw) {
      console.log(
        `Detail: fase situs "${r.raw.phase}" · mintOpen=${r.raw.mintOpen} · earned ${v.earned ?? "?"} kredit · sudah mint ${v.alreadyMinted ?? "?"} · cap ${v.walletCap ?? "?"}`,
      );
      if (v.status === "ELIG" && r.raw.mintOpen === false) {
        console.log(`Catatan: wallet ELIG, tapi mint Fox BELUM buka (fase checker) — jatah tercatat, belum bisa di-mint sekarang.`);
      }
    }
    await rotator.closeAll();
    return code;
  }

  // ---- mode pkey.txt (nama resmi; fallback ke wallet.txt lama bila ada)
  let usedFallback = false;
  if (!walletFile) {
    if (fs.existsSync(path.resolve("pkey.txt"))) {
      walletFile = "pkey.txt";
    } else if (fs.existsSync(path.resolve("wallet.txt"))) {
      walletFile = "wallet.txt";
      usedFallback = true;
    } else {
      walletFile = "pkey.txt";
    }
  }
  const walletPath = path.resolve(walletFile);
  if (!fs.existsSync(walletPath)) {
    usage();
    console.log(`\nFile pkey.txt tidak ditemukan di folder ini. Buat file itu, isi satu private key per baris (lihat pkey.example.txt), chmod 600 pkey.txt, lalu jalankan lagi. Key jangan pernah dikirim lewat chat.`);
    return 2;
  }
  if (usedFallback) {
    console.log(`Catatan: pkey.txt tidak ditemukan, memakai wallet.txt yang ada — nama resminya sekarang pkey.txt. Ganti nama file itu jadi pkey.txt.`);
  }
  // Peringatan izin file: key di dalam file ini — jangan sampai kebaca orang lain.
  try {
    const mode = fs.statSync(walletPath).mode & 0o777;
    if (process.platform !== "win32" && mode & 0o077) {
      console.log(`\n⚠️  PERINGATAN KERAS: izin ${walletFile} sekarang ${mode.toString(8)} — file berisi PRIVATE KEY dan bisa dibaca user lain di mesin ini.`);
      console.log(`    Perbaiki sekarang juga:  chmod 600 ${walletFile}\n`);
    }
  } catch {}

  // Baris pertama WAJIB muncul seketika — sebelum file dibaca & parsing
  // dimulai — supaya layar tidak pernah diam tanpa kabar.
  sayProgress(`Membaca ${walletFile}...`);
  const text = fs.readFileSync(walletPath, "utf8");
  let lastThousand = 0;
  const { entries, invalid, duplicates } = await parseWalletTextChunked(
    text,
    (processed, totalCandidates) => {
      const thousand = Math.floor(processed / 1000);
      if (thousand > lastThousand) {
        lastThousand = thousand;
        sayProgress(`menurunkan alamat: ${processed}/${totalCandidates} baris key terbaca...`);
      }
    },
    500,
  );
  for (const inv of invalid) {
    console.error(`INVALID: baris ${inv.line} di ${walletFile} tidak berisi private key yang valid (isi baris tidak ditampilkan demi keamanan).`);
  }
  if (!entries.length) {
    console.log(`Tidak ada wallet valid di ${walletFile} (${invalid.length} baris invalid). Periksa formatnya — lihat pkey.example.txt.`);
    await rotator.closeAll();
    return 2;
  }
  sayInfo(`Proxy: ${proxyMode}`);
  if (proxyAuto && !proxyList.length && !noProxy) {
    sayInfo(`Peringatan: --proxy-auto aktif tapi tidak ada sumber proxy terkonfigurasi (--proxy-file / --proxy / FOX_PROXY) — mode auto tidak akan punya proxy untuk dipakai; run lanjut direct + retry seperti biasa.`);
  }
  if (!jsonOut) {
    console.log(`Mengecek ${entries.length} wallet...${duplicates ? ` (${duplicates} duplikat alamat dilewati)` : ""}${invalid.length ? ` (${invalid.length} baris invalid)` : ""}`);
  } else {
    console.error(`Mengecek ${entries.length} wallet...`);
  }

  // Simpan inkremental: HANYA untuk hasil.txt default (bukan --out,
  // bukan --no-out). Di awal batch file ditimpa berisi header saja;
  // setiap vonis final ELIG (atau semua vonis bila --all-results)
  // langsung di-append. Di akhir, finish() menulis ulang versi final
  // terurut. Run yang terputus tetap meninggalkan ELIG yang ketemu.
  const incremental = !noOut && !outExplicit;
  const incrementalPath = incremental ? path.resolve(outFile) : null;
  if (incremental) {
    try {
      fs.writeFileSync(incrementalPath, TXT_HEADER + "\n");
    } catch {}
  }
  const onFinalResult = incremental
    ? (r) => {
        if (allResults || r.verdict.status === "ELIG") {
          fs.appendFileSync(incrementalPath, formatTxtRow(r) + "\n");
        }
      }
    : null;

  const results = await runBatch(entries, {
    concurrency,
    progress,
    jsonOut,
    timeoutMs: 15000,
    tries: 2,
    maxRetry,
    brake,
    proxyState: rotator,
    onFinalResult,
  });
  const anyRaw = results.find((r) => r.raw);
  const phaseNote =
    anyRaw && anyRaw.raw.mintOpen === false
      ? `Catatan: mint Fox saat ini BELUM buka di situs (fase "${anyRaw.raw.phase}") — angka ini jatah yang tercatat, bukan yang sudah bisa di-mint.`
      : null;
  const code = finish(results, { invalidCount: invalid.length, duplicates, phaseNote });
  await rotator.closeAll();
  return code;
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(2);
  });
