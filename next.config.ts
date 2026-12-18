import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Web Bluetooth is only allowed on secure pages (https, or localhost); Vercel serves https.
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'Permissions-Policy', value: 'bluetooth=(self)' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    }];
  },
};

export default nextConfig;
