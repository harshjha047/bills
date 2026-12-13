import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { apiUrl } from "@/lib/api-url";
import LogoutButton from "./logout-button";

async function getMe(): Promise<{ username: string } | null | "unreachable"> {
  const cookie = (await cookies()).toString();
  const res = await fetch(`${apiUrl}/api/auth/me`, {
    headers: { cookie },
    cache: "no-store",
  }).catch(() => null);
  if (!res) return "unreachable";
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`API error ${res.status}`);
  return res.json();
}

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
  const me = await getMe();
  if (me === "unreachable") {
    return (
      <main>
        <h1>API not reachable</h1>
        <p className="error" role="alert">
          The web app cannot reach the API at {apiUrl}. Start both apps with{" "}
          <code>npm run dev</code> from the repository root, and MongoDB with{" "}
          <code>npm run db:up</code>.
        </p>
      </main>
    );
  }
  if (!me) redirect("/login");
  return (
    <>
      <header>
        <nav className="topnav" aria-label="Main">
          <strong>Bill Finder</strong>
          <Link href="/documents">Documents</Link>
          <Link href="/audits">Audits</Link>
          <Link href="/review">Review</Link>
          <Link href="/vendors">Vendors</Link>
        </nav>
        <span>
          Signed in as <strong>{me.username}</strong> <LogoutButton />
        </span>
      </header>
      <main>{children}</main>
    </>
  );
}
