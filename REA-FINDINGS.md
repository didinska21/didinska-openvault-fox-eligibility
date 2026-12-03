# OpenVault — Fox (openvault.art/fox) — REA Findings

Tanggal: 3 Des 2026 · Metode: REA (bundle statis + probe server live) ·
Status: protokol cek TERBUKTI live tanpa login & tanpa signature.

## Identitas proyek

- **OpenVault** (openvault.art) — marketplace/explorer seni on-chain
  (Ethereum, Base, Robinhood, HyperEVM, ApeChain). X resmi @OpenVaultDotArt.
- **"Fox" / "Foxes"** — koleksi NFT baru OpenVault: **supply 2.500, FREE mint,
  Ethereum mainnet (chainId 1)**. Copy bundle persis:
  *"Free mint if your wallet is >3 years old with activity. Or hold a
  qualifying collection. Max 3 per wallet."* Koleksinya satire soal logo
  rubah oranye wallet Web3 besar — konteks saja, tidak berpengaruh ke protokol.
- Halaman `/fox` = **Wallet Checker + mint** untuk Foxes. Eligibility yang
  dicek script ini = **hak mint gratis Fox per wallet**, dalam bentuk
  `remaining` (sisa jatah mint, maks 3).

## Arsitektur (bukti bundle)

- SPA Vite satu bundle utama `index-CYAZJ486.js` (736.982 byte,
  SHA-256 `d8b469b718d262d6a852ffa7dcf407f9643dc58bc15845b0dd6e082b3ebacbcb`)
  + chunk lazy `walletconnect-…js`, `bridge-page-…js`, `ccip-…js`.
  Hosting Fly.io di balik header keamanan ketat (CSP `connect-src 'self'`
  + arweave/ipfs/walletconnect).
- Semua API same-origin `/api/…`. Konfigurasi publik: `GET /api/config`.
- REA CLI `analyze-javascript-application` atas folder unduhan:
  **Evidence induk `ev_c78ea0ffe12d9f3b91e9583ab45139b397b210f96b1ded5630094ad5fc3e1782`**,
  ringkasan `ev_ef3a9d66318f712e78b86ff35e0ea37b2b9d9a4c4a8bac65d3020349436f8409`,
  coverage tampilan ringkasan 22/22. Keterbatasan REA: ekspansi alias
  selector dibatasi (512 state) — tidak memengaruhi temuan fox, yang
  dibuktikan ulang dengan grep manual + probe live.

## Konfigurasi live (GET /api/config, 3 Des 2026)

```json
"fox": {"chainId": 1, "address": null, "claims": true,
        "phase": "checker", "name": null, "walletCap": "3"}
```

- Fase situs saat ini = **`checker`** — mint BELUM buka, alamat kontrak
  Fox masih `null` (belum di-set di config). Jadi saat ini yang hidup
  memang hanya ceknya; mint-nya belum bisa jalan untuk siapa pun.
- `walletCap` = 3 (maks 3 Fox per wallet, 1 per kredit).

## Alur connect wallet — PERSISNYA (ini temuan kuncinya)

Di browser: user connect wallet (wagmi/WalletConnect, projectId ada di
config) → situs mengambil **alamat** dari konektor → memanggil:

```
POST https://openvault.art/api/fox/check
Content-Type: application/json
Body: {"wallet": "0xAlamat"}
```

- **TIDAK ADA signature login.** Tidak ada nonce, tidak ada SIWE/EIP-4361,
  tidak ada EIP-712, tidak ada header Authorization di seluruh jalur fox
  (fungsi pemanggil di bundle, `Jr()`, hanya memanggil helper fetch
  `Ye(url, {wallet})` → POST JSON; helper yang sama dipakai semua `/api/`).
  Kata `signMessage`/`personal_sign` di bundle berasal dari library
  viem/wagmi generik + fitur marketplace Seaport di halaman lain —
  **bukan** dipakai alur fox.
- Probe live membuktikan: POST tanpa header Origin/Authorization apa pun
  → **200** dengan jawaban lengkap. GET → 404 `{"error":"Route not found."}`.
  Alamat rusak → 400 `{"error":"Enter a valid wallet address."}`.
- Konsekuensi untuk script: **private key hanya dipakai LOKAL untuk
  menurunkan alamat.** Tidak ada pesan yang ditandatangani, tidak ada
  kredensial yang dikirim — yang dikirim ke server hanya alamat publik,
  persis seperti situsnya sendiri.

## Bentuk respons /api/fox/check (terbukti live, 2 alamat uji publik)

```json
{
  "wallet": "0x…", "chainId": 1, "contract": null, "phase": "checker",
  "burnerCheck": {"enabled": true},
  "checkedAt": 1796315243,
  "mintOpen": false,
  "age":    {"old": true, "firstOutgoingAt": 1482851270, "txHash": "0x…",
             "cutoff": 1701536400, "history": "passed",
             "earned": true, "used": false, "usable": true, "retryable": false},
  "riggle": {"earned": false, "used": false, "usable": false, "retryable": false},
  "poda":   {"earned": false, "used": false, "usable": false,
             "unavailable": false, "retryable": false},
  "mintState": {"retryable": false},
  "earned": 1, "alreadyMinted": 0, "walletCap": 3,
  "supplyLeft": null, "remaining": 1, "retryable": false,
  "snapshot": {"riggle": {"live": true},
               "poda": {"block": 128127162, "hash": "c4d38d…", "final": true}}
}
```

Field yang mungkin muncul pada wallet tertentu (dari kode UI):
`blocked: true` + `linked: <jumlah>` — wallet ter-link ke wallet lain
(anti-sybil: *"Your wallet was linked to N wallets. You cannot mint a Fox
on this wallet."*), dan `age.history: "funderLimit"` + `age.funderLimit`
— wallet pendana pertama sudah mendukung terlalu banyak wallet.
`retryable: true` (di root / `age` / `mintState`) = bacaan server belum
final → situs menampilkan tombol Retry — script memvonis **BELUM TAHU**.

## Syarat eligibility (dari copy resmi di bundle + respons live)

Maks **3 kredit**, masing-masing bernilai 1 Fox, `remaining` = kredit
terpakai-belum-dipakai dikurangi `alreadyMinted`, dibatasi `walletCap` 3:

1. **Kredit UMUR (age)** — transaksi keluar pertama ≤ `cutoff` 1701536400
   (2 Des 2023 — "lebih dari 3 tahun") **dan** lolos cek riwayat Ethereum:
   `historyCounts` kebutuhan **20 hari aktif** (hari dengan ≥1 tx keluar),
   **6 beli NFT (secondaryBuys)**, **10 swap ERC20 (erc20Swaps)**.
   FAQ bundle: *"20 active days where you sent at least 1 tx. Bought 6
   NFTs, or made 10 swaps."* Kombinasi boolean persisnya (apakah beli ATAU
   swap) dihitung server — tidak terlihat di bundle (unknown, lihat bawah).
   Bukti live: alamat nol tua tapi `activeDays 0/20` → `history:"failed"`,
   `earned:false`. Alamat vektor tes (tx pertama 2016, history passed) →
   `earned:true, remaining:1`.
2. **Kredit RIGGLE** — memegang Riggle NFT yang **teraktivasi**
   (dicek live oleh server, `snapshot.riggle.live: true`).
3. **Kredit PODA** — memegang Poda (NFT genesis OpenVault) **unlisted**
   pada snapshot **2 Des 2026 06:40 ET**, blok 128127162
   (`snapshot.poda.final: true`).

Vonis situs (fungsi `im()`/`gt()` di bundle): `remaining > 0` → bisa mint
(fase `checker`: *"eligible, belum tentu"* — mint belum buka);
`remaining === 0` → tidak ada jatah; ada `retryable` → bacaan parsial.

## Jalur claim/mint (DIDOKUMENTASIKAN, SENGAJA TIDAK DIPAKAI script)

- `POST /api/fox/claim {wallet, quantity}` → server membalas tanda terima
  bertanda tangan server: `{claim: {wallet, ageCredit, riggleCredit,
  podaCredit, expiry}, signature, chainId, contract}`.
- Browser lalu memanggil kontrak `claim(Claim, bytes signature)` —
  **itu transaksi on-chain** (ABI di bundle: `claim`, `minted(address)`,
  `totalMinted()`, event `Claimed`, error `MintClosed/WrongWallet/
  ClaimExpired/InvalidSignature/…Used/Reentrancy`).
- Script cek ini **tidak** memanggil `/api/fox/claim` dan **tidak**
  mengirim transaksi apa pun. Itu konsisten dengan pagar tugasnya:
  cek saja.
- `GET /api/fox/events?wallet=0x…` = SSE status mint live — tidak perlu
  untuk cek.

## Unknown (jujur)

- Rumus server persis untuk `history: "passed"` (kombinasi 20/6/10) dan
  logika `burnerCheck`/linking antar-wallet ada di server, tidak di bundle.
- Daftar snapshot Poda & kepemilikan Riggle dibaca server; dari luar hanya
  jawaban per alamat yang terlihat — memang begitu desainnya.
- Alamat kontrak Fox belum diumumkan di config (`null`) per 3 Des 2026;
  jadwal buka mint tidak tertulis di bundle/config.
