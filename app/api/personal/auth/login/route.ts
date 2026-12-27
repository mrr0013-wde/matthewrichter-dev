import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";

// Starts the Google sign-in flow for /personal.

export async function GET(req: NextRequest) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return NextResponse.json({ error: "GOOGLE_CLIENT_ID not configured" }, { status: 500 });
  }
  const state = randomBytes(16).toString("hex");
  const redirectUri = `${req.nextUrl.origin}/api/personal/auth/callback`;

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "select_account");

  const res = NextResponse.redirect(url);
  res.cookies.set("personal_oauth_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  // Only this one page can ask to be returned to; anything else goes to /personal.
  if (req.nextUrl.searchParams.get("next") === "/investing") {
    res.cookies.set("personal_oauth_next", "/investing", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    });
  } else {
    res.cookies.delete("personal_oauth_next");
  }
  return res;
}
