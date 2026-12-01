/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Next 16 treats localhost vs 127.0.0.1 as different origins and blocks
  // /_next/* (hydration + HMR) from 127.0.0.1 unless listed here. Without this,
  // Detect SSR-paints DEMO forever and Refresh does nothing.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  // Rewrites match case-insensitively by default, but the middleware matcher
  // does not: /OV-API/* reached the backend without the authz pipeline (no
  // CSRF, no LOCAL_ONLY). Case-sensitive routes make /OV-API/* a plain 404.
  experimental: { caseSensitiveRoutes: true },
  async rewrites() {
    const ov = process.env.OPENVAULT_API || "http://127.0.0.1:5000";
    return [
      { source: "/ov-api/:path*", destination: `${ov}/:path*` },
      { source: "/ov-api", destination: `${ov}/` },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Permissions-Policy",
            value: "publickey-credentials-get=(self), publickey-credentials-create=(self)",
          },
          // The console acts with the admin token once signed in; no other
          // page may frame it (clickjacking). The desktop shell uses loadURL.
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },
};

export default nextConfig;
