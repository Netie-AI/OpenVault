"use client";

import React from "react";
import { X } from "lucide-react";

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  maxWidth?: "sm" | "md" | "lg" | "xl" | "2xl" | "3xl" | "4xl";
}

/**
 * Simple titled dialog with a sticky header.
 *
 * For anything that needs a portal, an animated backdrop or a custom footer,
 * use `ui/Modal` — this one renders in place and is intentionally minimal.
 */
const Modal: React.FC<ModalProps> = ({ isOpen, onClose, title, children, maxWidth = "md" }) => {
  if (!isOpen) return null;

  const widthClasses = {
    sm: "max-w-sm",
    md: "max-w-md",
    lg: "max-w-lg",
    xl: "max-w-xl",
    "2xl": "max-w-2xl",
    "3xl": "max-w-3xl",
    "4xl": "max-w-4xl",
  };

  return (
    // Same scrim as ui/Modal: a theme token on light skins, a dark wash on dark ones.
    <div className="fixed inset-0 bg-background/70 dark:bg-black/55 dim:bg-black/55 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`bg-card text-foreground rounded-[24px] border border-border/50 ${widthClasses[maxWidth]} w-full shadow-2xl max-h-[90vh] overflow-y-auto`}
      >
        <div className="sticky top-0 bg-card border-b border-border/50 px-4 py-4 sm:px-6 flex items-center justify-between gap-3 rounded-t-[24px]">
          <h3 className="min-w-0 text-lg font-semibold text-foreground">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="shrink-0 rounded-lg text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>
        <div className="p-6">{children}</div>
      </div>
    </div>
  );
};

export default Modal;
