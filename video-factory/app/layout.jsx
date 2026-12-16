import "./globals.css";

export const metadata = {
  title: "Video Factory — Precision URL-to-Video Studio",
  description: "Turn any public website and brief into a reviewed, cinema-grade motion video.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
