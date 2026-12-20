# Terima email ubung.my.id tanpa port 25

Alur:
Gmail -> Cloudflare Email Routing -> Email Worker -> HTTPS POST -> Tunnel -> aplikasi di VPS

## 1. Bersihkan VPS dan DNS
- Pastikan Mailpit sudah terhapus (`ss -tulpn | grep -E ':(1025|8025)\s'` kosong).
- Hapus entri port forward lama di panel NATVPS.
- Cloudflare DNS: hapus MX lama ke mail.ubung.my.id, A `mail`, TXT SPF lama, TXT `mail._domainkey`.

## 2. Aplikasi penerima webhook + WhatsApp Baileys (folder app/)
    cd app
    npm install
    cp .env.example .env
    openssl rand -hex 24          # isi ke WEBHOOK_SECRET di .env
    # Isi WA_TARGET_JID di .env (mis. 6281234567890@s.whatsapp.net atau ID grup @g.us)
    node server.js                # scan QR code WhatsApp yang muncul di terminal

Cek JID pribadi / JID grup dari log WA masuk (mode test):
    node server.js --test         # atau: npm run wa:test / set WA_TEST_LOG=true di .env
    # Lalu kirim pesan ke bot atau di grup; JID pengirim & JID grup akan tampil di terminal.

Tes lokal:
    curl -X POST http://localhost:3030/webhook \
      -H "Content-Type: application/json" \
      -H "X-Webhook-Secret: isi_secret" \
      -d '{"from":"a@b.com","to":"tes@ubung.my.id","subject":"tes","text":"Kode OTP Anda 123456"}'

Untuk produksi jalankan dengan PM2 (sesudah QR terhubung atau lihat QR lewat `pm2 logs webhook`):
    npm i -g pm2
    pm2 start server.js --name webhook
    pm2 save && pm2 startup

Fitur anti-ban & penyimpanan:
- Log email disimpan di `app/data/emails.json` dengan retensi otomatis **3 hari** (chat WhatsApp tidak disimpan ke JSON).
- Koneksi WhatsApp **tidak online 24 jam**: otomatis aktif **10 menit**, lalu istirahat (disconnect bersih tanpa logout) **3 menit**. Email yang masuk saat istirahat antre di JSON dan dikirim bertahap saat online kembali.
- Bot hanya merespons perintah (`!status`, `!cek`, `!help`) dari nomor/grup whitelist (`WA_TARGET_JID` dan `WA_ALLOWED_JIDS`).
- Pesan email yang **melebihi 30 karakter atau berisi HTML** diarahkan ke tautan sekali lihat `https://lacuk.ubung.my.id/<kode>` yang dilayani server lokal di `127.0.0.1:99`.

## 3. Tunnel (folder tunnel/)
1. Cloudflare Zero Trust -> Networks -> Tunnels -> Create a tunnel -> Cloudflared, salin token.
2. Di VPS: `./tunnel/run-cloudflared.sh TOKEN`
3. Public Hostname 1: `app.ubung.my.id` -> HTTP -> `localhost:3030`
4. Public Hostname 2: `lacuk.ubung.my.id` -> HTTP -> `localhost:99`
5. Jangan pasang Cloudflare Access di kedua hostname ini (webhook dijaga secret, tautan sekali lihat memakai kode acak).

Tes dari luar: `curl -i -X POST https://app.ubung.my.id/webhook`
Hasil 401 = tunnel dan aplikasi tersambung.

## 4. Aktifkan Email Routing
Cloudflare -> ubung.my.id -> Email -> Email Routing -> Enable, setujui record MX dan SPF otomatis.

## 5. Deploy Email Worker (folder email-worker/)
    cd email-worker
    npm install
    npx wrangler login
    npx wrangler secret put WEBHOOK_SECRET    # isi sama persis dengan di aplikasi
    npx wrangler deploy

Ubah WEBHOOK_URL di wrangler.jsonc kalau hostname Anda berbeda.

## 6. Catch-all ke Worker
Email Routing -> Routing rules -> Catch-all address -> Send to a Worker -> email-worker -> Save, status Active.

## 7. Tes
Kirim email dari Gmail ke tes123@ubung.my.id. Log aplikasi harus menampilkan baris "Email untuk: ...".
Debug Worker: `cd email-worker && npx wrangler tail`

## Masalah umum
| Gejala | Penyebab |
|---|---|
| Bounce | Worker error: cek `wrangler tail` (URL atau secret salah) |
| Tidak ada log dan tidak ada bounce | Catch-all belum Active atau MX lama belum dihapus |
| Worker dapat 401 | Secret Worker dan aplikasi tidak sama |
| Worker dapat 502/530 | Tunnel mati atau aplikasi tidak jalan di port 3030 |

Catatan: lampiran email diabaikan, hanya teks dan HTML yang diteruskan.
