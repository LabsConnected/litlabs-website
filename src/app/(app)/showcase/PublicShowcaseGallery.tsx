import Link from "next/link";
import { ArrowRight, ArrowUpRight, Building2, FlaskConical } from "lucide-react";
import { PROJECT_LIST } from "./projects";
import {
  formatBits,
  getPlanCreditAllowance,
} from "@/config/plan-entitlements";
import "@/app/public-pages-tlc.css";

/**
 * PublicShowcaseGallery — the /showcase index for signed-out visitors.
 *
 * Previously this route bounced strangers to the sign-in page even though
 * the /showcase/[slug] demo pages are public. Now visitors get a real
 * gallery of the public product demos instead of a login wall.
 * Signed-in users keep the full app-shell showcase experience.
 */
export default function PublicShowcaseGallery() {
  return (
    <div className="litt-public-light bg-white text-[#0e1510] selection:bg-[#8fd14f]/60">
    <div className="mx-auto w-full max-w-5xl px-4 pb-20 pt-10 sm:px-6">
      <p className="mb-3 text-xs font-bold uppercase tracking-[0.28em] text-accent">
        Showcase
      </p>
      <h1 className="mb-4 text-4xl font-black tracking-tight text-[#0e1510] md:text-6xl">
        See what LiTT can build.
      </h1>
      <p className="mb-8 max-w-2xl text-base leading-relaxed text-[#0e1510]/60 md:text-lg">
        Start with a real customer site — live today. Then walk through full
        product demonstrations, from the first prompt to the finished result.
        Each demo shows the mission, the plan, and every build step along the
        way.
      </p>

      <a
        href="https://www.litlabs.net/sites/e15fb697-03a1-43c5-a4d4-71f163ef2d79/"
        target="_blank"
        rel="noreferrer"
        className="group mb-12 flex flex-col gap-4 rounded-2xl border border-[#8fd14f] bg-[#f2f7ea] p-6 shadow-[0_20px_54px_rgba(14,60,26,0.08)] transition-all hover:-translate-y-1 sm:p-8"
      >
        <span className="inline-flex w-fit items-center gap-2 rounded-full bg-accent px-3 py-1.5 text-xs font-bold text-on-accent">
          <Building2 size={13} /> Live customer work
        </span>
        <h2 className="text-2xl font-black text-[#0e1510] md:text-3xl">
          Grand Haven Roofing
        </h2>
        <p className="max-w-2xl text-sm leading-relaxed text-[#0e1510]/60 md:text-base">
          A real roofing company in Grand Haven, Michigan. Their website was
          built with LiTT and is live today — services up front, a
          free-estimate call to action, and the headline “Your Roof, Our
          Priority.”
        </p>
        <span className="inline-flex items-center gap-2 text-sm font-bold text-[#0e7490]">
          Visit the live site
          <ArrowUpRight
            size={14}
            className="transition-transform group-hover:translate-x-1"
          />
        </span>
      </a>

      <p className="mb-6 inline-flex items-center gap-2 rounded-full border border-[#cfdec4] bg-[#f2f7ea] px-3 py-1.5 text-xs font-bold text-[#0e1510]/55">
        <FlaskConical size={13} className="text-[#0e7490]" />
        Product demonstrations — illustrative simulations, not live customer work
      </p>

      <div className="grid gap-4 md:grid-cols-3">
        {PROJECT_LIST.map((project) => {
          const Icon = project.icon;
          return (
            <Link
              key={project.slug}
              href={`/showcase/${project.slug}`}
              className="group rounded-2xl border border-[#cfdec4] bg-white p-6 shadow-[0_20px_54px_rgba(14,60,26,0.08)] transition-all hover:-translate-y-1 hover:border-[#8fd14f]"
            >
              <div
                className="mb-5 flex h-11 w-11 items-center justify-center rounded-xl"
                style={{ backgroundColor: `${project.accent}20`, color: project.accent }}
              >
                <Icon size={20} />
              </div>
              <h2 className="mb-2 text-lg font-black text-[#0e1510]">
                {project.title}
              </h2>
              <p className="mb-4 text-sm leading-relaxed text-[#0e1510]/55">
                {project.outcome}
              </p>
              <div className="mb-5 flex flex-wrap gap-1.5">
                {project.tools.slice(0, 3).map((tool) => (
                  <span
                    key={tool}
                    className="rounded-full border border-[#cfdec4] bg-[#f2f7ea] px-2 py-0.5 text-[10px] font-bold text-[#0e1510]/50"
                  >
                    {tool}
                  </span>
                ))}
              </div>
              <span
                className="inline-flex items-center gap-2 text-sm font-bold"
                style={{ color: project.accent }}
              >
                View the demo
                <ArrowRight
                  size={14}
                  className="transition-transform group-hover:translate-x-1"
                />
              </span>
            </Link>
          );
        })}
      </div>

      <div className="mt-12 rounded-2xl border border-[#cfdec4] bg-gradient-to-br from-accent/10 to-[#8fd14f]/15 p-8 text-center">
        <h2 className="mb-2 text-2xl font-black text-[#0e1510]">
          Ready to run your own mission?
        </h2>
        <p className="mx-auto mb-6 max-w-xl text-sm leading-relaxed text-[#0e1510]/60">
          Start free with {formatBits(getPlanCreditAllowance("starter"))} LiTTBits. Give LiTT a brief and watch it plan,
          build, and verify — the same loop you just walked through.
        </p>
        <Link
          href="/sign-up"
          className="inline-flex items-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-black text-on-accent transition-transform hover:scale-[1.02]"
        >
          Start building free <ArrowRight size={15} />
        </Link>
      </div>
    </div>
    </div>
  );
}
