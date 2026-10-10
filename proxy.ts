import { NextResponse, type NextRequest } from "next/server";

// didkevinrunoveracat.com is attached to this same Vercel project. Any request
// arriving on that host is rewritten to the one-line answer page, so the rest of
// the site (matthewrichter.dev, /personal, /api) is untouched.
const KEVIN_HOST = "didkevinrunoveracat.com";

export function proxy(request: NextRequest) {
  const host = (request.headers.get("host") ?? "").split(":")[0].toLowerCase();
  if (host !== KEVIN_HOST && host !== `www.${KEVIN_HOST}`) return;

  if (request.nextUrl.pathname === "/kevin") return;
  return NextResponse.rewrite(new URL("/kevin", request.url));
}

export const config = {
  // Skip Next's own assets, the icon, and API routes (cron + Gmail sync must not be touched).
  matcher: ["/((?!_next/|api/|icon\\.svg|favicon\\.ico).*)"],
};
