import type { NextConfig } from "next";

// Restrict Server Action invocations to the app's own host. Next already does
// this by default; passing the configured host keeps it working when the
// deployment host (e.g. www.) differs from the request host.
function getAppHost(): string | undefined {
  const url = process.env.NEXT_PUBLIC_APP_URL;
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

const appHost = getAppHost();

const nextConfig: NextConfig = {
  poweredByHeader: false,
  images: {
    formats: ["image/avif", "image/webp"],
    minimumCacheTTL: 60 * 60 * 24 * 30,
    remotePatterns: [
      {
        protocol: "https",
        hostname: "imgproxy.attic.sh",
      },
      {
        protocol: "https",
        hostname: "attic.sh",
      },
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
    ],
  },
  experimental: {
    agentUpgrade: "security",
    ...(appHost ? { serverActions: { allowedOrigins: [appHost] } } : {}),
    optimizePackageImports: [
      "framer-motion",
      "lucide-react",
      "recharts",
      "date-fns",
      "react-icons",
    ],
  },
};

export default nextConfig;
