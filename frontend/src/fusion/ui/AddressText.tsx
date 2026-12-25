"use client";
import { useState, type MouseEvent } from "react";
import { Check, Copy } from "lucide-react";
import { shortAddress } from "../core";
import { copyText } from "./copyText";
import { TEXT_DIM } from "./tokens";

/** A shortened address with copy, linked only when the caller knows a page exists for it. */
export function AddressText({ address, href, onOpen }: { address: string; href?: string; onOpen?: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    copyText(address, {
      onCopied: () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      onRefused: () => setCopied(false),
    });
  const external = !!href && href.startsWith("https:");
  const open =
    onOpen &&
    ((event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      onOpen();
    });
  return (
    <span className={`flex items-center gap-1 font-mono text-xs ${TEXT_DIM}`}>
      {href ? (
        <a
          href={href}
          title={address}
          onClick={open}
          className="underline underline-offset-4 hover:text-white"
          {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
        >
          {shortAddress(address)}
        </a>
      ) : (
        <span title={address}>{shortAddress(address)}</span>
      )}
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy address ${address}`}
        className="grid h-7 w-7 place-items-center hover:text-white"
      >
        {copied ? (
          <Check aria-hidden="true" className="h-3.5 w-3.5" />
        ) : (
          <Copy aria-hidden="true" className="h-3.5 w-3.5" />
        )}
      </button>
      <span role="status" className="sr-only">
        {copied ? "Address copied" : ""}
      </span>
    </span>
  );
}
