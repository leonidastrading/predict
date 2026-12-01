import { NextResponse, type NextRequest } from "next/server";
import { checkBasicAuth } from "@/lib/auth";

// Every page and export needs basic auth. Cron routes are checked separately
// against CRON_SECRET (Vercel Cron sends it as a bearer token).
export function proxy(req: NextRequest) {
  if (req.nextUrl.pathname.startsWith("/api/cron/")) return NextResponse.next();
  const ok = checkBasicAuth(
    req.headers.get("authorization"),
    process.env.BASIC_AUTH_USER,
    process.env.BASIC_AUTH_PASSWORD,
  );
  if (ok) return NextResponse.next();
  const configured = !!process.env.BASIC_AUTH_USER && !!process.env.BASIC_AUTH_PASSWORD;
  return new NextResponse(
    configured ? "Sign-in needed." : "Sign-in is not set up yet: BASIC_AUTH_USER and BASIC_AUTH_PASSWORD must be set in Vercel.",
    { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Predict", charset="UTF-8"' } },
  );
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
