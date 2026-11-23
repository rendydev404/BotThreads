import type { Metadata } from "next";
import localFont from "next/font/local";
import { AdminConsole } from "@/components/admin/console-shell";
import "./admin-brutal.css";

/**
 * Huruf judul tema neo-brutal (Poppins 700/800, subset latin); hanya dimuat di konsol admin.
 * Disimpan di repo, bukan next/font/google: font Google kedua membuat build Turbopack di CI Linux gagal
 * ("next/font/google queries have exactly one entry"), dan file lokal juga tidak butuh jaringan saat build.
 */
const brutalHead = localFont({
  src: [
    { path: "./fonts/poppins-700-latin.woff2", weight: "700", style: "normal" },
    { path: "./fonts/poppins-800-latin.woff2", weight: "800", style: "normal" },
  ],
  variable: "--font-brutal-head",
  display: "swap",
});

/**
 * Isi konsol baru dirender setelah profil dan izin admin terbaca di peramban (sengaja: data admin tidak
 * boleh dimuat sebelum peran diketahui), jadi navigasi ke /admin/* boleh menunggu. Lihat
 * node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/02-route-segment-config/instant.md.
 */
export const instant = false;

export const metadata: Metadata = {
  title: "Konsol Admin · BotThreads",
  robots: { index: false, follow: false },
};

/**
 * Konsol admin platform: aplikasi terpisah dari dashboard pelanggan (kerangka, menu, dan URL sendiri
 * di bawah /admin). Hanya staf platform yang bisa membukanya; izin tiap modul diatur di Peran & Hak Akses.
 */
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <AdminConsole fontClass={brutalHead.variable}>{children}</AdminConsole>;
}
