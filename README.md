# Renara Route — Sistem Operasional & Delivery Multi-Peran

Aplikasi web berbasis Node.js, Express, dan MySQL untuk mengelola operasional pesanan dan pengiriman pada **Renara Mochi** dengan pemisahan hak akses antar-peran.

## Fitur Utama
1. **Manajemen Multi-Peran & Isolasi Sesi:**
   - **Owner:** Akses penuh mengelola katalog produk, data pelanggan, persetujuan/pencabutan akses Kurir & Kasir, serta pemantauan laporan pendapatan.
   - **Kasir:** Input pelanggan baru & pesanan baru, memantau daftar pesanan yang sudah terinput, serta memperbarui status pesanan hanya pada tahap **Packing** dan **Terkirim** (serah terima ke kurir).
   - **Kurir:** Melihat rute pengiriman dan memperbarui status pengantaran pesanan.
2. **Riwayat Transaksi Delivery & Grafik Tren:**
   - Arsip riwayat transaksi delivery lengkap dengan filter **Hari, Bulan, dan Tahun** serta grafik tren penjualan harian dan bulanan untuk memantau periode terlaris.

## Cara Menjalankan di Lokal
1. Salin file `.env.example` menjadi `.env`, lalu sesuaikan konfigurasi database MySQL dan akun Owner (`OWNER_EMAIL`, `OWNER_PASSWORD` minimal 12 karakter).
2. Impor skema database ke MySQL (`renara_route`).
3. Jalankan perintah berikut di terminal:
   ```bash
   npm install
   npm start