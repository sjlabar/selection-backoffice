import type { Metadata } from "next";
import { AppNav } from "@/components/app-nav";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Selection.pk",
    template: "%s · Selection.pk",
  },
  description: "Selection.pk back office. Currency PKR, timezone Asia/Karachi.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <AppNav />
          <div className="content">
            <header className="topbar">
              <p>Selection.pk back office</p>
              <p className="meta">PKR · Asia/Karachi · Not signed in</p>
            </header>
            <main>{children}</main>
          </div>
        </div>
      </body>
    </html>
  );
}
