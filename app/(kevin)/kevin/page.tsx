import type { Metadata } from "next";

// Served at didkevinrunoveracat.com (every path on that host is rewritten here by proxy.ts).
export const metadata: Metadata = {
  title: "yes he did",
  description: "Did Kevin run over a cat?",
  openGraph: {
    title: "yes he did",
    description: "Did Kevin run over a cat?",
    url: "https://didkevinrunoveracat.com",
    type: "website",
  },
};

export default function DidKevinRunOverACat() {
  return (
    <main className="fixed inset-0 flex items-center justify-center bg-white text-black">
      <p className="text-3xl sm:text-5xl font-medium tracking-tight">yes he did</p>
    </main>
  );
}
