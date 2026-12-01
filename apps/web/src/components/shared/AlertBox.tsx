import React from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

type AlertType = "info" | "success" | "warning" | "danger";

interface AlertBoxProps {
  type: AlertType;
  /** Short headline. Optional, so a one-line notice can be just the message. */
  title?: string;
  /** What happened and what to do next. */
  message?: React.ReactNode;
  /** Extra content under the message, e.g. a short list. */
  children?: React.ReactNode;
  /** One button or link, shown after the text. */
  action?: React.ReactNode;
  className?: string;
}

const STYLES: Record<AlertType, { container: string; icon: string; Icon: LucideIcon }> = {
  info: { container: "bg-info-bg border-info-border", icon: "text-info", Icon: Info },
  success: {
    container: "bg-success-bg border-success-border",
    icon: "text-success",
    Icon: CheckCircle2,
  },
  warning: {
    container: "bg-warning-bg border-warning-border",
    icon: "text-warning",
    Icon: AlertTriangle,
  },
  danger: { container: "bg-danger-bg border-danger-border", icon: "text-danger", Icon: XCircle },
};

/**
 * Compact notice for a page or a card: an icon, a short title and the message.
 * Use it for every save result, warning and error so they never look like
 * ordinary page text. For a larger callout with an icon tile and an actions
 * row, use `ui/WarningCallout`.
 *
 * Danger notices are announced at once (role="alert"); the others are polite
 * (role="status").
 */
const AlertBox: React.FC<AlertBoxProps> = ({
  type,
  title,
  message,
  children,
  action,
  className,
}) => {
  const style = STYLES[type] ?? STYLES.info;
  const Icon = style.Icon;

  return (
    <div
      role={type === "danger" ? "alert" : "status"}
      className={cn("flex items-start gap-3 rounded-xl border p-4", style.container, className)}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", style.icon)} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        {title && <p className="text-sm font-medium text-foreground">{title}</p>}
        {message && (
          <div className={cn("text-sm leading-relaxed text-foreground/80", title && "mt-0.5")}>
            {message}
          </div>
        )}
        {children}
        {action && <div className="mt-3 flex flex-wrap items-center gap-2">{action}</div>}
      </div>
    </div>
  );
};

export default AlertBox;
