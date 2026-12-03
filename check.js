#!/usr/bin/env node
/**
 * OpenVault Fox — Eligibility Checker (Node.js, 1 dependency: ethers v6)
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
 *   npm install                                # sekali saja (ethers)
 *   node check.js                              # baca pkey.txt di folder ini
 *   node check.js --file pkey.txt [--json] [--out hasil.txt]
 *   node check.js 0xAlamatPublik              # cek 1 alamat, tanpa key
 *   node check.js --selftest                   # tes offline
 *
 * Exit code: 0 = ada ELIG & bersih · 1 = semua TIDAK · 2 = ada
 * BELUM TAHU / INVALID / ERROR.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";

const API_BASE = "https://openvault.art";
const CHECK_PATH = "/api/fox/check";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

// ------------------------------------------------------------ parsing pkey.txt
// Satu key per baris. Format yang diterima:
//   <64 hex>  |  0x<64 hex>  |  label,<key>  |  label: <key>  |  label <key>
// Baris kosong & baris mulai # diabaikan. Baris rusak -> INVALID, dan yang
// dilaporkan HANYA nomor barisnya — isi baris (yang berisi key) tidak
// pernah dicetak/di-echo ke mana pun.
const KEY_RE = /(0x)?[0-9a-fA-F]{64}/;

export function parseWalletText(text) {
  const entries = []; // {label, address, line}
  const invalid = []; // {line}
  const seen = new Map(); // addressLower -> first index
  let duplicates = 0;
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const line = idx + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const m = trimmed.match(KEY_RE);
    if (!m) {
      invalid.push({ line });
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
      invalid.push({ line });
      return;
    }
    const low = address.toLowerCase();
    if (seen.has(low)) {
      duplicates++;
      return;
    }
    seen.set(low, entries.length);
    entries.push({ label, address, line });
  });
  return { entries, invalid, duplicates };
}

// ------------------------------------------------------------ HTTP
async function requestJson(url, body, { timeoutMs = 20000, tries = 3 } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": UA },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, ok: res.ok, json, raw: text.slice(0, 300) };
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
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
    return { address, verdict: { status: "BELUM TAHU", remaining: null, detail: String(msg) }, raw: null };
  }
  return { address, verdict: judge(r.json), raw: r.json };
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

export function formatTxtContent(sorted) {
  return [TXT_HEADER, ...sorted.map(formatTxtRow)].join("\n") + "\n";
}

function writeResultFile(file, sorted, allResults) {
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
    fs.writeFileSync(file, formatTxtContent(sorted));
  }
  return file;
}

// ------------------------------------------------------------ batch runner
async function runBatch(items, { concurrency = 3, progress = true, jsonOut = false, timeoutMs, tries }) {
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
      let r;
      try {
        r = await checkAddress(item.address, { timeoutMs, tries });
      } catch (e) {
        r = {
          address: item.address,
          verdict: { status: "BELUM TAHU", remaining: null, credits: {}, detail: `jaringan: ${e.message}` },
          raw: null,
        };
      }
      r.label = item.label || "";
      results[i] = r;
      done++;
      lastProgressAt = Date.now();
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
  const txt = formatTxtContent(sorted);
  console.assert(txt.startsWith(TXT_HEADER), txt);
  console.assert(txt.split("\n")[1].startsWith("1 | 0xBBB | ELIG"), txt);

  console.log("SELFTEST OK — derivasi alamat (2 vektor) + parser pkey.txt + vonis + formatter cocok ✔");
  return 0;
}

// ------------------------------------------------------------ main
function usage() {
  console.log(`OpenVault Fox — Eligibility Checker (free mint Foxes, Ethereum)

Pakai:
  node check.js [--file pkey.txt] [--json] [--out hasil.txt]
                [--concurrency 3] [--no-progress] [--no-sort] [--no-out]
  node check.js 0xAlamatPublik [--json]     # cek 1 alamat, tanpa key
  node check.js --selftest

pkey.txt = satu private key per baris (hex 64, 0x boleh),
atau "label,pvkey" / "label: pvkey". Key HANYA dipakai menurunkan
alamat secara lokal — tidak ditandatangani, tidak dikirim ke server.
Hasil batch otomatis tersimpan ke hasil.txt (kecuali --no-out);
--out <nama.txt|csv|json> menggantikan nama default itu.

HASIL batch terurut: ELIG dulu (sisa mint terbanyak), lalu TIDAK,
lalu BELUM TAHU. --no-sort = urutan file asli.
Kolom hasil.txt: ${TXT_HEADER}`);
}

const isEvmAddress = (s) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s.trim());

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) return selftest();
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return 2;
  }
  const jsonOut = args.includes("--json");
  const progress = !args.includes("--no-progress");
  const noSort = args.includes("--no-sort");
  const noOut = args.includes("--no-out");
  const ci = args.indexOf("--concurrency");
  let concurrency = ci >= 0 ? parseInt(args[ci + 1], 10) : 3;
  if (!Number.isFinite(concurrency) || concurrency < 1) concurrency = 3;
  if (concurrency > 10) concurrency = 10;
  const oi = args.indexOf("--out");
  const outFile = oi >= 0 ? args[oi + 1] : "hasil.txt";
  const fi = args.indexOf("--file");
  let walletFile = fi >= 0 ? args[fi + 1] : null;

  // Mode alamat publik tunggal: posisional 0x... atau --address
  let singleAddress = null;
  const ai = args.indexOf("--address");
  if (ai >= 0) singleAddress = args[ai + 1] || null;
  if (!singleAddress) {
    const pos = args.find((a) => isEvmAddress(a));
    if (pos) singleAddress = pos;
  }
  if (!walletFile && !singleAddress) {
    const posFile = args.find((a) => /\.(txt|csv|json)$/i.test(a) && !a.startsWith("-") && a !== outFile);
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
        writeResultFile(outFile, sorted, results);
        savedPath = path.resolve(outFile);
      } catch (e) {
        saveError = e.message;
      }
    }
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
      else if (savedPath) console.log(`Hasil tersimpan: ${savedPath}`);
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
    const r = await checkAddress(singleAddress.trim(), { timeoutMs: 30000, tries: 3 });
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

  const text = fs.readFileSync(walletPath, "utf8");
  const { entries, invalid, duplicates } = parseWalletText(text);
  for (const inv of invalid) {
    console.error(`INVALID: baris ${inv.line} di ${walletFile} tidak berisi private key yang valid (isi baris tidak ditampilkan demi keamanan).`);
  }
  if (!entries.length) {
    console.log(`Tidak ada wallet valid di ${walletFile} (${invalid.length} baris invalid). Periksa formatnya — lihat pkey.example.txt.`);
    return 2;
  }
  if (!jsonOut) {
    console.log(`Mengecek ${entries.length} wallet...${duplicates ? ` (${duplicates} duplikat alamat dilewati)` : ""}${invalid.length ? ` (${invalid.length} baris invalid)` : ""}`);
  } else {
    console.error(`Mengecek ${entries.length} wallet...`);
  }
  const results = await runBatch(entries, {
    concurrency,
    progress,
    jsonOut,
    timeoutMs: 15000,
    tries: 2,
  });
  const anyRaw = results.find((r) => r.raw);
  const phaseNote =
    anyRaw && anyRaw.raw.mintOpen === false
      ? `Catatan: mint Fox saat ini BELUM buka di situs (fase "${anyRaw.raw.phase}") — angka ini jatah yang tercatat, bukan yang sudah bisa di-mint.`
      : null;
  return finish(results, { invalidCount: invalid.length, duplicates, phaseNote });
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(2);
  });
