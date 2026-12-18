import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "./db";
import { getSession } from "./api";
import { recordSignIn } from "./signIns";
import { SSO_APP, saveSsoConfig, ssoConfig } from "./sso";
import { accountForPass, checkedVia, noPassword, originFrom, verifyPass, type SsoAccount, type SsoAccounts, type SsoPass } from "./ssoCore";

// The two halves of "Sign in with Amethyst": off to Amethyst, and back with a pass.
const COOKIE = "nitrolog_sso_state";

type Row = { id: number; username: string; is_admin: number; amethyst_id: string | null; role_at: number };
const COLS = "id, username, is_admin, amethyst_id, role_at";
const asAccount = (r: Row | undefined): SsoAccount | undefined =>
  r && { id: r.id, username: r.username, role: r.is_admin ? "admin" : "user", ext: r.amethyst_id, roleAt: r.role_at };

/** NitroLog's accounts, for the Amethyst sign-in (see accountForPass). */
const accounts: SsoAccounts = {
  app: "NitroLog",
  roles: ["user", "admin"],
  byExt: ext => asAccount(db.prepare(`SELECT ${COLS} FROM users WHERE amethyst_id = ?`).get(ext) as Row | undefined),
  byName: name => asAccount(db.prepare(`SELECT ${COLS} FROM users WHERE username = ? COLLATE NOCASE`).get(name) as Row | undefined),
  create(name, role, roleAt) {
    const username = name.trim().toLowerCase();
    if (!/^[a-z0-9_.-]{2,40}$/.test(username)) throw new Error(`"${username}" won't work as a NitroLog username (2-40 letters, numbers, dots, dashes or underscores).`);
    try {
      const info = db.prepare("INSERT INTO users (username, password, is_admin, role_at, recall_alerts) VALUES (?, ?, ?, ?, 0)").run(username, noPassword(), role === "admin" ? 1 : 0, roleAt);
      return asAccount(db.prepare(`SELECT ${COLS} FROM users WHERE id = ?`).get(info.lastInsertRowid) as Row)!;
    } catch { throw new Error(`There's already a NitroLog account named "${username}".`); }
  },
  link: (id, ext) => db.transaction(() => {
    if (ext) db.prepare("UPDATE users SET amethyst_id = NULL WHERE amethyst_id = ? AND id != ?").run(ext, id);
    db.prepare("UPDATE users SET amethyst_id = ? WHERE id = ?").run(ext, id);
  })(),
  setRole: (id, role, roleAt) => { db.prepare("UPDATE users SET is_admin = ?, role_at = ? WHERE id = ?").run(role === "admin" ? 1 : 0, roleAt, id); },
  otherAdmin: id => !!db.prepare("SELECT 1 FROM users WHERE is_admin = 1 AND disabled = 0 AND id != ?").get(id),
};

/** GET /api/sso?start=1: remembers this attempt in a cookie and sends the browser to Amethyst. */
export function startSso(req: NextRequest): NextResponse {
  const cfg = ssoConfig();
  const origin = originFrom(n => req.headers.get(n));
  if (!cfg) return NextResponse.redirect(new URL("/login?sso_error=Sign+in+with+Amethyst+isn%27t+set+up", origin));
  const state = crypto.randomBytes(24).toString("base64url");
  // A Hub link says where Amethyst is now, signed with the shared secret: follow it if it moved.
  const q = req.nextUrl.searchParams;
  const via = checkedVia(cfg.secret, q.get("via"), q.get("vsig"));
  if (via && via !== cfg.url && !cfg.fromEnv) saveSsoConfig({ url: via, secret: cfg.secret });
  const to = new URL("/sso", via ?? cfg.url);
  to.search = new URLSearchParams({ app: SSO_APP, return: `${origin}/api/sso/callback`, state }).toString();
  const res = NextResponse.redirect(to);
  res.cookies.set(COOKIE, state, { httpOnly: true, sameSite: "lax", path: "/api/sso", maxAge: 600, secure: origin.startsWith("https:") });
  return res;
}

/** Shared by the callback route: checks the pass and signs the person in. */
export async function finishSso(req: NextRequest): Promise<NextResponse> {
  const origin = originFrom(n => req.headers.get(n));
  const fail = (msg: string) => {
    const r = NextResponse.redirect(new URL(`/login?sso_error=${encodeURIComponent(msg)}`, origin));
    r.cookies.delete({ name: COOKIE, path: "/api/sso" });
    return r;
  };
  const cfg = ssoConfig();
  if (!cfg) return fail("Sign in with Amethyst isn't set up here.");
  const q = req.nextUrl.searchParams;
  const cookie = req.cookies.get(COOKIE)?.value ?? "";
  if (!cookie || cookie !== q.get("state")) return fail("That sign-in didn't start here. Try again.");
  let pass: SsoPass;
  try { pass = verifyPass(cfg.secret, q.get("token"), { aud: origin, nonce: cookie, app: SSO_APP }); }
  catch (e) { return fail((e as Error).message); }
  if (pass.iss && pass.iss !== cfg.url && !cfg.fromEnv) saveSsoConfig({ url: pass.iss, secret: cfg.secret });
  let id: number;
  try { id = accountForPass(pass, accounts).id; }
  catch (e) { return fail((e as Error).message); }
  const user = db.prepare("SELECT id, username, disabled, token_version FROM users WHERE id = ?").get(id) as
    { id: number; username: string; disabled: number; token_version: number } | undefined;
  if (!user) return fail("That account went away. Try again.");
  if (user.disabled) return fail("That account is turned off.");
  const session = await getSession();
  session.user = { id: user.id, username: user.username, v: user.token_version };
  await session.save();
  recordSignIn(user.id, req);
  const res = NextResponse.redirect(new URL("/", origin));
  res.cookies.delete({ name: COOKIE, path: "/api/sso" });
  return res;
}
