import type { Metadata, Viewport } from "next";
import { AppBar, BottomBar } from "@/components/shell";
import { ThemeProvider, ThemeScript } from "@/components/theme-provider";
import { ToastProvider } from "@/components/ui/toast";
import "./globals.css";

export const metadata: Metadata = {
  // A route segment can export `metadata.title` and the tab then reads
  // "Vault | OpenVault"; without one it stays "OpenVault".
  title: { default: "OpenVault", template: "%s | OpenVault" },
  description: "Keep your AI keys, passwords and deploys safe on this computer.",
};

// viewport-fit=cover lets the bottom bar pad itself past a phone's home bar.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body>
        <ThemeProvider>
          {/* One toast stack for the whole app, so useToast() works on every page. */}
          <ToastProvider>
            <a
              href="#main"
              className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
            >
              Skip to page content
            </a>
            <AppBar />
            {children}
            <BottomBar />
          </ToastProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
