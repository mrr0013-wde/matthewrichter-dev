import type { Metadata } from "next";
import { isAuthed } from "@/lib/personal/auth";

export const metadata: Metadata = {
  title: "Investing | Matthew Richter",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function InvestingLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  if (!(await isAuthed())) {
    return (
      <main className="min-h-screen flex items-center justify-center px-6">
        <div className="w-full max-w-sm rounded-2xl border border-[#33373d] bg-[#1d2025] p-8 text-center">
          <p className="text-blue-500 font-mono text-xs tracking-wider mb-2">PRIVATE AREA</p>
          <h1 className="text-2xl font-black mb-6">Matthew only 🔒</h1>
          <a
            href="/api/personal/auth/login?next=/investing"
            className="block w-full px-6 py-3 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-lg transition-colors"
          >
            Sign in with Google
          </a>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen">
      <nav className="border-b border-[#33373d] bg-[#14161a]">
        <div className="max-w-5xl mx-auto px-6 py-4 flex items-center gap-4 sm:gap-6 text-sm">
          <a href="/investing" className="font-mono font-bold text-[#ededed]">
            investing<span className="text-blue-500">.</span>
          </a>
          <a href="/investing" className="text-[#a3a3a3] hover:text-white transition-colors">15-min bot</a>
          <a href="/investing/claude" className="text-[#a3a3a3] hover:text-white transition-colors">$100</a>
          <a href="/personal" className="ml-auto text-[#737373] hover:text-white transition-colors">
            ← personal
          </a>
        </div>
      </nav>
      {children}
    </main>
  );
}
