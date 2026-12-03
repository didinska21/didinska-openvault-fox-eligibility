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

Kenapa pakai `ethers` (satu-satunya dependency): menurunkan alamat dari
private key itu operasi secp256k1 + Keccak-256 — menulis kriptografi itu
sendiri dari nol rawan salah senyap. `ethers` pustaka yang teraudit, dan
derivasinya di script ini diverifikasi lawan vektor tes terkenal di
`--selftest`.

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
```

- Urutan hasil: ELIG dulu (sisa mint terbanyak), lalu TIDAK, lalu
  BELUM TAHU. `--no-sort` = urutan file.
- **BELUM TAHU** artinya server bilang bacaannya belum final
  (`retryable`) atau panggilan gagal — bukan ditebak jadi TIDAK.
  Jalankan lagi saja nanti.
- Wallet yang `blocked` (ter-link ke banyak wallet lain oleh sistem
  anti-sybil server) divonis TIDAK dengan catatan `blocked`.
- Exit code: `0` = ada ELIG & bersih · `1` = semua TIDAK ·
  `2` = ada BELUM TAHU / INVALID / error.

Flag lain: `--json` (output mesin, progress pindah ke stderr),
`--out nama.txt|csv|json`, `--no-out`, `--concurrency 3` (maks 10),
`--no-progress`, `--file file-lain.txt`.

## Yang TIDAK dilakukan script ini

- Tidak mint / claim — endpoint `/api/fox/claim` dan transaksi kontrak
  `claim(...)` didokumentasikan di findings tapi **sengaja tidak
  disentuh**. Mint lakukan sendiri di situsnya saat sudah buka.
- Tidak login, tidak membuat akun, tidak approve, tidak transfer.
- Tidak mengarang hasil: field yang tidak dijawab server dilaporkan
  apa adanya sebagai BELUM TAHU.
