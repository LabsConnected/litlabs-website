import { redirect } from "next/navigation";

/**
 * /register is the public "Start free" door used by the landing page.
 * The real sign-up flow lives at /sign-up (Clerk); this route forwards
 * there and keeps a chosen plan (?plan=creator_lite) intact so the
 * choice is not lost on the way in.
 */
export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const plan = typeof params.plan === "string" ? params.plan : null;
  redirect(plan ? `/sign-up?plan=${encodeURIComponent(plan)}` : "/sign-up");
}
