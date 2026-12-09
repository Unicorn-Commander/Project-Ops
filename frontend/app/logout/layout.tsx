import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Signed out",
  robots: { index: false, follow: false },
};

export default function LogoutLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
