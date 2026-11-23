"use client";

import Image from "next/image";
import Link from "next/link";
import logoText from "./assets/logo-text.svg";
import logo from "./assets/logo.svg";

export function Mark({ className = "h-10 w-10" }: { className?: string }) {
  return (
    <Image src={logo} alt="" width={29} height={29} className={className} />
  );
}

export function ConnectionLoader() {
  // Teal strokes on the card's own color: the ring in the middle is a hole
  // in the line, so its fill is the card behind it.
  return (
    <svg
      viewBox="0 0 140 46"
      className="mx-auto h-12 w-36 overflow-visible text-brand-text"
      role="status"
      aria-label="Connecting"
    >
      <path
        d="M18 23C40 23 46 8 70 23C94 38 100 23 122 23"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        className="connection-loader-path"
      />
      <circle
        cx="18"
        cy="23"
        r="5"
        fill="currentColor"
        className="connection-loader-dot connection-loader-dot-left"
      />
      <circle cx="70" cy="23" r="9" className="fill-raised" />
      <circle
        cx="70"
        cy="23"
        r="4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <circle
        cx="122"
        cy="23"
        r="5"
        fill="currentColor"
        className="connection-loader-dot connection-loader-dot-right"
      />
    </svg>
  );
}

export function Logo() {
  return (
    <Link prefetch={false} href="/" className="logo" aria-label="Bench home">
      <Image src={logoText} alt="Bench" width={112} height={24} preload />
    </Link>
  );
}
