import Image from "next/image";
import Link from "next/link";

type BrandLogoProps = {
  showText?: boolean;
  /** Null renders a decorative, non-link mark (e.g. the chat
   * presence avatar) instead of a second home link beside the
   * header logo. */
  href?: string | null;
  size?: number;
  className?: string;
  variant?: "mark" | "full";
};

export function BrandLogo({
  showText = true,
  href = "/",
  size = 30,
  className = "",
  variant = "mark",
}: BrandLogoProps) {
  // Larry 2026-12-15: headers wear his chosen wide Tech-Nature logo
  // (public/branding/littree-labstudios-logo.png, byte-identical to his
  // file) on a white chip; the small "mark" stays the LiTT robot.
  if (variant === "full") {
    const width = Math.round(size * 3.6);
    const mark = (
      <Image
        src="/branding/littree-labstudios-logo.png"
        alt={href === null ? "" : "LiTTree LabStudios"}
        width={width}
        height={Math.round(width / 3)}
        priority
        sizes={`${width}px`}
        className="h-auto max-w-full object-contain"
      />
    );
    const chipClass = `inline-flex min-w-0 shrink-0 items-center rounded-lg bg-white px-2 py-1 shadow-sm ring-1 ring-black/10 ${className}`;
    if (href === null) return <span className={chipClass}>{mark}</span>;
    return (
      <Link href={href} aria-label="LiTTree LabStudios home" className={chipClass}>
        {mark}
      </Link>
    );
  }
  const iconSrc = "/brand/litt-robot-96.png";
  const showWordmark = showText;

  const inner = (
    <>
      <Image
        src={iconSrc}
        alt={href === null ? "" : "LiTT"}
        width={size}
        height={size}
        priority
        sizes={`${size}px`}
        className="shrink-0 rounded-lg object-contain"
      />

      {showWordmark && (
        <span className="whitespace-nowrap text-sm font-black tracking-[-0.02em] text-white">
          <span>LiTTree</span>
          <span className="ml-1 text-zinc-300">LabStudios</span>
        </span>
      )}
    </>
  );
  if (href === null) {
    return (
      <span aria-hidden className={`inline-flex min-w-0 items-center gap-2.5 ${className}`}>
        {inner}
      </span>
    );
  }
  return (
    <Link
      href={href}
      aria-label="LiTTree LabStudios home"
      className={`inline-flex min-w-0 items-center gap-2.5 ${className}`}
    >
      {inner}
    </Link>
  );
}
