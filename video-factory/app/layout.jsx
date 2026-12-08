import "./globals.css";

export const metadata = {
  title: "Video Factory — Local video workspace",
  description: "Turn a website and creative brief into a reviewed, editable video project.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
