# OpenVault Fox — Cek Eligibility Free Mint (Node.js)

Checker kecil untuk halaman https://openvault.art/fox — hasil REA atas
bundle live 3 Des 2026. Temuan lengkap, bukti bundle, dan bentuk respons
server ada di [`REA-FINDINGS.md`](./REA-FINDINGS.md).

## Fakta utamanya dulu

**Foxes** = koleksi NFT OpenVault: supply 2.500, **FREE mint, Ethereum
mainnet**, maks **3 per wallet**. Jatahnya dari 3 kredit (masing-masing 1 Fox):

1. **UMUR** — wallet bertransaksi keluar pertama >3 tahun lalu (≤ 2 Des 2023)
   **dan** riwayat Ethereum-nya lolos hitungan server: 20 hari aktif,
   6 beli NFT / 10 swap ERC20.
2. **RIGGLE** — pegang Riggle NFT yang teraktivasi.
3. **PODA** — pegang Poda (genesis OpenVault) unlisted saat snapshot
   2 Des 2026.

Saat REA dibuat, situs masih fase **`checker`**: mint belum buka dan
alamat kontraknya belum di-set. Jadi angka di hasil = jatah yang
tercatat, belum tentu sudah bisa di-mint hari ini.

## Cara situs mengecek (dan cara script ini — sama persis)

```
POST https://openvault.art/api/fox/check   {"wallet": "0xAlamat"}
```

**Tidak ada signature login.** Tidak ada nonce/SIWE/Authorization —
"connect wallet" di situs cuma cara browser mengambil alamatmu, lalu
alamat itu dikirim ke endpoint di atas. Terbukti live: panggilan tanpa
header auth apa pun dijawab lengkap oleh server.

## Soal private key — baca ini baik-baik

Script ini membaca `pkey.txt` yang **kamu isi sendiri di VPS-mu**,
dan key-nya dipakai untuk **satu hal saja: menurunkan alamat secara
lokal** (pakai library `ethers`). Setelah itu:

- Key **tidak pernah** ditandatangani atas apa pun — endpoint-nya
  memang tidak meminta signature.
- Key **tidak pernah** dikirim ke server — yang dikirim hanya alamat
  publik, persis seperti situsnya.
- Key **tidak pernah** dicetak ke layar/log/file hasil. Baris rusak di
  `pkey.txt` dilaporkan cuma nomor barisnya.
- Script **tidak** memanggil endpoint claim dan **tidak** mengirim
  transaksi on-chain apa pun. Cek saja.

Kenapa pakai `ethers`: menurunkan alamat dari private key itu operasi
secp256k1 + Keccak-256 — menulis kriptografi itu sendiri dari nol rawan
salah senyap. `ethers` pustaka yang teraudit, dan derivasinya di script
ini diverifikasi lawan vektor tes terkenal di `--selftest`.
Dependency kedua, `undici`, dipakai hanya untuk dukungan proxy
(`ProxyAgent`) — fetch bawaan Node tidak bisa lewat proxy. Alasan
memilih undici: ia mesin fetch yang sama dengan yang dipakai Node
sendiri, jadi timeout `AbortSignal`, body JSON, header, dan parsing
respons perilakunya identik; yang berubah cuma jalurnya (dispatcher).

**Aturan keras pkey.txt:**
- Isi file itu **hanya di VPS/komputer kamu sendiri**. Jangan pernah
  kirim private key lewat chat, Telegram, atau email — ke siapa pun,
  termasuk ke Potato.
- `chmod 600 pkey.txt` (script akan memperingatkan keras bila izinnya
  terbuka).
- `pkey.txt` sudah masuk `.gitignore` — jangan di-commit, jangan
  di-upload ke mana pun.

## Jalanin

```bash
npm install                  # sekali saja — mengambil ethers
node check.js --selftest     # tes offline (derivasi alamat + parser)

cp pkey.example.txt pkey.txt
chmod 600 pkey.txt
# edit pkey.txt: hapus baris contoh, isi private key kamu, 1 per baris

node check.js                # cek semua wallet di pkey.txt
```

Format `pkey.txt` — satu key per baris, pilih gaya mana pun:

```
0x<private key hex 64>
<private key hex 64 tanpa 0x>
utama,0x<private key>
cadangan: 0x<private key>
```

Baris kosong & `#` komentar diabaikan. Alamat yang sama dari key yang
ditulis dua kali dicek sekali (dedup berdasarkan alamat turunan).
Baris yang tidak berisi key valid dicatat `INVALID baris N` — isinya
tidak ditampilkan.

Catatan nama file: nama resminya sekarang `pkey.txt`. Bila `pkey.txt`
tidak ada tapi `wallet.txt` lama masih ada, script tetap memakai
`wallet.txt` itu sambil mencetak catatan — tapi ganti namanya jadi
`pkey.txt`. Nama file lain tetap bisa ditunjuk dengan `--file`.

Tidak mau pakai key sama sekali juga bisa — cek alamat publik langsung:

```bash
node check.js 0xAlamatPublik
```

## File besar (mis. 34.000 key)

Parsing 34.000 key itu pekerjaan CPU (derivasi alamat satu-satu), jadi
sekarang layarnya tidak diam lagi:

```
Membaca pkey.txt...
menurunkan alamat: 1000/34000 baris key terbaca...
menurunkan alamat: 2000/34000 baris key terbaca...
...
Mengecek 34000 wallet...
[1/34000] 0x... — ELIG · sisa mint 1 · ...
[2/34000] 0x... — TIDAK · sisa mint 0 · ...
```

- Baris `Membaca ...` muncul seketika; progress menurunkan alamat
  jalan tiap 1.000 baris; sesudah itu progress cek `[i/N]` per wallet
  seperti biasa, plus heartbeat `... masih jalan` bila server lambat.
- `--no-progress` mematikan baris-baris progress (parsing maupun
  per-wallet, termasuk heartbeat) — yang tersisa hanya info pembuka
  (`Proxy: ...` + `Mengecek N wallet...`), tabel final, dan ringkasan.
- Untuk file raksasa kamu bisa naikkan `--concurrency 10` (maksimum).
  Risiko jujur: server bisa makin lambat / rate-limit; yang timeout
  tetap divonis BELUM TAHU dan ditangani auto-retry di bawah, bukan
  ditebak TIDAK.

## Hasilnya

Progress menggulir ke bawah per wallet, lalu tabel final + ringkasan,
dan otomatis tersimpan ke **`hasil.txt`**:

```
Mengecek 3 wallet...
[1/3] 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf — ELIG · sisa mint 1 · umur=ELIG riggle=TIDAK poda=TIDAK
[2/3] 0x... — TIDAK · sisa mint 0 · umur=TIDAK riggle=TIDAK poda=TIDAK

sisa mint | address | status | umur elig/tidak | riggle elig/tidak | poda elig/tidak
1 | 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf | ELIG | ELIG | TIDAK | TIDAK
0 | 0x... | TIDAK | TIDAK | TIDAK | TIDAK

RINGKASAN: dicek 2 · ELIG 1 · TIDAK 1 · BELUM TAHU 0 · total sisa mint 1
Hasil tersimpan: /path/ke/hasil.txt
hasil.txt hanya berisi yang ELIG: 1 baris (yang TIDAK/BELUM TAHU dibuang dari hasil; pakai --all-results bila mau semua).
```

- **`hasil.txt` hanya berisi yang ELIG.** Yang TIDAK dan BELUM TAHU
  dibuang dari file hasil (header tetap ada; kalau ELIG = 0, file-nya
  berisi header saja). Tabel di layar dan ringkasan tetap menampilkan
  semua hitungan.
- **Simpan inkremental:** khusus `hasil.txt` default (bukan `--out`),
  file itu dibuat berisi header di awal batch, lalu setiap wallet ELIG
  langsung ditambahkan begitu vonis finalnya keluar. Di akhir batch
  file ditulis ulang dalam keadaan final terurut. Manfaatnya: run
  34k yang terputus di tengah (Ctrl-C, VPS mati, dsb) tetap
  meninggalkan ELIG yang sudah ketemu di `hasil.txt` — belum terurut,
  tapi tidak hilang.
- `--all-results` mengembalikan perilaku lama: `hasil.txt` memuat
  semua vonis (dan yang di-append inkremental juga semua vonis).
- Ekspor `--out nama.csv` / `--out nama.json` dan output `--json`
  SELALU memuat semua hasil (ada kolom status) — yang ELIG-saja hanya
  file `.txt`.
- Urutan hasil: ELIG dulu (sisa mint terbanyak), lalu TIDAK, lalu
  BELUM TAHU. `--no-sort` = urutan file.
- **BELUM TAHU** artinya server bilang bacaannya belum final
  (`retryable`) atau panggilan gagal sesudah auto-retry habis — bukan
  ditebak jadi TIDAK.
- Wallet yang `blocked` (ter-link ke banyak wallet lain oleh sistem
  anti-sybil server) divonis TIDAK dengan catatan `blocked`.
- Exit code: `0` = ada ELIG & bersih · `1` = semua TIDAK ·
  `2` = ada BELUM TAHU / INVALID / error (dihitung dari SEMUA wallet,
  bukan hanya ELIG).

Flag lain: `--json` (output mesin, progress pindah ke stderr),
`--out nama.txt|csv|json`, `--no-out`, `--concurrency 3` (maks 10),
`--no-progress`, `--file file-lain.txt`.

## Auto-retry (server sibuk / rate-limit)

Bacaan history Fox itu berat, jadi jawaban `retryable` dari server
itu wajar — sekarang script menanganinya sendiri di dalam satu run:

- Respons `retryable`, HTTP 429, pesan "too many" / "rate limit",
  timeout, dan error jaringan **diulang otomatis** dengan backoff
  5 → 15 → 30 → 60 detik (header `Retry-After` dari server dihormati
  bila ada), maksimal `--max-retry 4` kali per wallet di luar
  percobaan pertama. `--no-retry` mematikan (perilaku lama).
- Baris retry terlihat menggulir:
  `[i/N] 0x... — server sibuk (429/rate-limit), retry 2/4 dalam 15 dtk...`
- Kalau banyak wallet kena rate-limit bersamaan (≥3 dalam 60 detik),
  semua worker **jeda global 30 detik** bersama, sekali cetak:
  `banyak rate-limit — jeda global 30 dtk...`
- Sesudah retry habis dan masih gagal, vonisnya tetap **BELUM TAHU**
  dengan catatan "sudah retry N kali" — tidak pernah ditebak TIDAK.

## Proxy rotating (opsional)

Default-nya **tanpa proxy** (direct), seperti sebelumnya. Tiga cara
mengaktifkan, semua opsional:

```bash
# 1) Daftar proxy — rotasi round-robin per percobaan request
node check.js --proxy-file proxies.txt

# 2) Satu gateway rotating (IP keluar berputar di sisi provider),
#    atau set env FOX_PROXY dengan nilai yang sama
node check.js --proxy http://user:pass@gateway-contoh:port

# 3) Mode hemat — mulai direct, proxy BARU aktif sesudah
#    rate-limit global pertama terdeteksi
node check.js --proxy-auto --proxy-file proxies.txt
```

- Format `proxies.txt`: satu proxy per baris —
  `http://user:pass@host:port`, `host:port`, atau
  `host:port:user:pass`. Lihat `proxies.example.txt`. File itu berisi
  kredensial: `chmod 600 proxies.txt`, sudah masuk `.gitignore`,
  jangan pernah dikirim lewat chat.
- Di awal run ada satu baris mode yang aktif, mis.
  `Proxy: rotating dari proxies.txt (5 proxy)` — yang tampil hanya
  host:port, **kredensial tidak pernah tercetak** di output/log/error.
- Proxy yang gagal konek diperlakukan sebagai error jaringan:
  retry memakai proxy berikutnya.
- `--no-proxy` memaksa direct, menimpa konfigurasi file/env.
- `--proxy-auto` tanpa sumber proxy akan diperingatkan di awal run
  dan run lanjut direct + retry seperti biasa.

**Peringatan kuota:** kalau kamu pakai GhostProxies, kuota totalnya
hanya **1 GB** — mode proxy memakan kuota itu. Untuk run 34k,
`--proxy-auto` yang disarankan: direct dulu selama server masih
menerima, proxy hanya dipakai sesudah rate-limit benar-benar datang.

Env dev (bukan fitur pemakaian normal): `FOX_API_BASE` mengarahkan
endpoint API ke base URL lain, dipakai untuk pengujian lokal.

## Yang TIDAK dilakukan script ini

- Tidak mint / claim — endpoint `/api/fox/claim` dan transaksi kontrak
  `claim(...)` didokumentasikan di findings tapi **sengaja tidak
  disentuh**. Mint lakukan sendiri di situsnya saat sudah buka.
- Tidak login, tidak membuat akun, tidak approve, tidak transfer.
- Tidak mengarang hasil: field yang tidak dijawab server dilaporkan
  apa adanya sebagai BELUM TAHU.
