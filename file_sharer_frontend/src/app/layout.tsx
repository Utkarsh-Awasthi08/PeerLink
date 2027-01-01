import "./globals.css"
import type { Metadata } from 'next'
import { Inter } from 'next/font/google'
import { Toaster } from "react-hot-toast";
import Navbar from '@/components/Navbar';
import { PeerLinkProvider } from '@/context/PeerLinkContext';
import TransferMiniPlayer from '@/components/TransferMiniPlayer';

const inter = Inter({ subsets: ['latin'] })

export const metadata: Metadata = {
  metadataBase: new URL('https://p2p-peer-link.vercel.app'),
  title: 'PeerLink - Fast, Secure & Private P2P File Sharing',
  description: 'Share files between browsers and native apps for macOS, Windows and Android over encrypted WebRTC transport, with verified downloads. Device and network limits apply.',
  keywords: ['P2P file sharing', 'WebRTC file transfer', 'peer to peer file share', 'secure file transfer', 'browser file sharing', 'PeerLink'],
  authors: [{ name: 'PeerLink' }],
  verification: {
    google: '7cN5fnog38zTCwjJEYB1D0BvjDm421rfRXBrt-BnEcs',
  },
  openGraph: {
    title: 'PeerLink - Fast, Secure & Private P2P File Sharing',
    description: 'Encrypted cross-device file sharing with native apps and browser support, verified downloads and no cloud file upload.',
    type: 'website',
    siteName: 'PeerLink',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'PeerLink - Fast, Secure & Private P2P File Sharing',
    description: 'Encrypted cross-device file sharing with native apps and browser support, verified downloads and no cloud file upload.',
  },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en">
      <body className={inter.className}>
        <PeerLinkProvider>
          <Navbar />
          <TransferMiniPlayer />
          <main className="min-h-screen bg-gray-50 pt-16">
            {children}
            <Toaster position="top-center" reverseOrder={false} />
          </main>
        </PeerLinkProvider>
      </body>
    </html>
  )
}