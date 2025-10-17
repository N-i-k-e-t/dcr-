export const metadata = { title: "Marathi PDF → English", description: "OCR + Translate with OpenAI Vision" };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
