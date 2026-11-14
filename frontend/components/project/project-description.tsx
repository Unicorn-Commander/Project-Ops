"use client";

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * A project description is written as markdown (headings, bold labels,
 * lists, links). It used to be dropped into a <p>, which collapsed every
 * line break and showed the markup characters. Rendered here with explicit
 * element styles so it does not depend on a typography plugin, and folded
 * when long so it cannot push the rest of the page out of reach.
 */
const FOLD_AT = 900; // characters

export function ProjectDescription({ text }: { text?: string | null }) {
  const [open, setOpen] = useState(false);
  const value = (text ?? "").trim();
  if (!value) {
    return <p className="mt-1 text-muted-foreground">No description.</p>;
  }
  const long = value.length > FOLD_AT;

  return (
    <div className="mt-1">
      <div
        className={`relative text-foreground ${
          long && !open ? "max-h-72 overflow-hidden" : ""
        }`}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            h1: (p) => <h3 className="mt-4 mb-2 text-base font-semibold first:mt-0" {...p} />,
            h2: (p) => <h3 className="mt-4 mb-2 text-base font-semibold first:mt-0" {...p} />,
            h3: (p) => <h4 className="mt-3 mb-1 text-sm font-semibold first:mt-0" {...p} />,
            h4: (p) => <h4 className="mt-3 mb-1 text-sm font-semibold first:mt-0" {...p} />,
            p: (p) => <p className="mb-3 leading-relaxed last:mb-0" {...p} />,
            ul: (p) => <ul className="mb-3 list-disc space-y-1 pl-5" {...p} />,
            ol: (p) => <ol className="mb-3 list-decimal space-y-1 pl-5" {...p} />,
            a: (p) => (
              <a
                className="break-words text-primary underline underline-offset-2"
                target="_blank"
                rel="noopener noreferrer"
                {...p}
              />
            ),
            code: (p) => (
              <code className="break-words rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]" {...p} />
            ),
            pre: (p) => (
              <pre className="mb-3 overflow-x-auto rounded-md bg-muted p-3 text-sm" {...p} />
            ),
            blockquote: (p) => (
              <blockquote className="mb-3 border-l-2 border-border pl-3 text-muted-foreground" {...p} />
            ),
            table: (p) => (
              <div className="mb-3 overflow-x-auto">
                <table className="w-full border-collapse text-sm" {...p} />
              </div>
            ),
            th: (p) => <th className="border-b border-border px-2 py-1 text-left font-medium" {...p} />,
            td: (p) => <td className="border-b border-border px-2 py-1 align-top" {...p} />,
            hr: () => <hr className="my-4 border-border" />,
          }}
        >
          {value}
        </ReactMarkdown>
        {long && !open && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-card to-transparent" />
        )}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="mt-2 text-sm font-medium text-primary hover:underline"
          aria-expanded={open}
        >
          {open ? "Show less" : "Show full description"}
        </button>
      )}
    </div>
  );
}
