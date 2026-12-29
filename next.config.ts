import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Sample homepages in public/demo, served without the .html ending.
  async rewrites() {
    return [{ source: "/demo/:slug", destination: "/demo/:slug.html" }];
  },
};

export default nextConfig;
