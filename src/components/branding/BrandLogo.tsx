import Image from "next/image";
import Link from "next/link";

type BrandLogoProps = {
  showText?: boolean;
  href?: string;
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
  // Larry 2026-12-13: old colorful oval logo out everywhere. Both
  // variants wear the current LiTT robot mark; "full" adds the wordmark.
  const iconSrc = "/brand/litt-robot-96.png";
  const showWordmark = showText || variant === "full";

  return (
    <Link
      href={href}
      aria-label="LiTTree LabStudios home"
      className={`inline-flex min-w-0 items-center gap-2.5 ${className}`}
    >
      <Image
        src={iconSrc}
        alt="LiTT"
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
    </Link>
  );
}
